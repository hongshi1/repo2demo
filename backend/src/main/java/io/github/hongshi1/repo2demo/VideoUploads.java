package io.github.hongshi1.repo2demo;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.web.server.ResponseStatusException;

import java.io.*;
import java.nio.file.*;
import java.security.*;
import java.util.*;
import java.util.stream.Stream;

import static org.springframework.http.HttpStatus.*;

final class VideoUploads {
    static final int CHUNK_BYTES = 4 * 1024 * 1024;
    static final long MAX_VIDEO_BYTES = 2L * 1024 * 1024 * 1024;
    static final int MAX_SUBTITLE_BYTES = 1024 * 1024;
    private final ObjectMapper json;
    private final Path uploads;
    private final Path videos;
    private final VideoAdmission admission;
    private final Object[] locks = Stream.generate(Object::new).limit(64).toArray();

    VideoUploads(Path root, ObjectMapper json, VideoAdmission admission) throws IOException {
        this.json = json;
        this.uploads = Files.createDirectories(root.resolve("uploads"));
        this.videos = Files.createDirectories(root.resolve("videos"));
        this.admission = admission;
    }

    record Receipt(String name, long size, int chunks) {}
    record Part(int number, String sha256) {}
    record Status(String id, Receipt input, int chunkBytes, List<Part> received, String videoId) {}

    Status create(String name, long size) throws IOException {
        if (name == null || name.length() > 200 || !name.matches("(?i)[^/\\\\]+\\.mp4")) {
            throw new ResponseStatusException(BAD_REQUEST, "Choose an MP4 video.");
        }
        if (size < 1 || size > MAX_VIDEO_BYTES) {
            throw new ResponseStatusException(PAYLOAD_TOO_LARGE, "Videos must be at most 2 GiB.");
        }
        String id = UUID.randomUUID().toString();
        Path folder = Files.createDirectory(uploads.resolve(id));
        Receipt input = new Receipt(name, size, Math.toIntExact((size + CHUNK_BYTES - 1) / CHUNK_BYTES));
        writeJson(folder, "input.json", input);
        return status(id);
    }

    Status status(String id) throws IOException {
        Path directory = uploadFolder(id);
        synchronized (lock(id)) {
            Receipt input = receipt(directory);
            Path complete = directory.resolve("complete.json");
            if (Files.exists(complete)) {
                return new Status(id, input, CHUNK_BYTES, List.of(),
                        json.readTree(complete.toFile()).path("videoId").asText());
            }
            List<Part> received = new ArrayList<>();
            Map<String, String> redisReceipts = admission.receipts(id);
            for (int number = 0; number < input.chunks(); number++) {
                Path stamp = directory.resolve(number + ".sha256");
                if (Files.isRegularFile(stamp) && Files.isRegularFile(directory.resolve(number + ".part"))) {
                    String disk = Files.readString(stamp);
                    if (!disk.equals(redisReceipts.get(Integer.toString(number)))) {
                        admission.rememberChunk(id, number, disk);
                    }
                    received.add(new Part(number, disk));
                }
            }
            return new Status(id, input, CHUNK_BYTES, received, null);
        }
    }

    void put(String id, int number, String expectedHash, InputStream stream) throws IOException {
        Path directory = uploadFolder(id);
        Receipt input = receipt(directory);
        if (number < 0 || number >= input.chunks() || expectedHash == null ||
                !expectedHash.matches("[a-f0-9]{64}")) {
            throw new ResponseStatusException(BAD_REQUEST, "Invalid chunk index or checksum.");
        }
        int expected = (int) Math.min(CHUNK_BYTES, input.size() - (long) number * CHUNK_BYTES);
        byte[] bytes = stream.readNBytes(expected + 1);
        if (bytes.length != expected || !hex(digest().digest(bytes)).equals(expectedHash)) {
            throw new ResponseStatusException(UNPROCESSABLE_ENTITY, "Chunk size or checksum does not match.");
        }
        synchronized (lock(id)) {
            if (Files.exists(directory.resolve("complete.json"))) {
                throw new ResponseStatusException(CONFLICT, "Upload is already finalized.");
            }
            Path target = directory.resolve(number + ".part");
            Path stamp = directory.resolve(number + ".sha256");
            if (Files.exists(target) && Files.exists(stamp)) {
                if (!Files.readString(stamp).equals(expectedHash)) {
                    throw new ResponseStatusException(CONFLICT, "This chunk already has a different checksum.");
                }
                admission.rememberChunk(id, number, expectedHash);
                return;
            }
            Path temp = Files.createTempFile(directory, "chunk-", ".tmp");
            try {
                Files.write(temp, bytes);
                move(temp, target);
                Files.writeString(stamp, expectedHash);
                admission.rememberChunk(id, number, expectedHash);
            } finally {
                Files.deleteIfExists(temp);
            }
        }
    }

    void putSubtitles(String id, InputStream stream) throws IOException {
        Path directory = uploadFolder(id);
        byte[] bytes = stream.readNBytes(MAX_SUBTITLE_BYTES + 1);
        if (bytes.length == 0 || bytes.length > MAX_SUBTITLE_BYTES) {
            throw new ResponseStatusException(PAYLOAD_TOO_LARGE, "SRT must be between 1 byte and 1 MiB.");
        }
        synchronized (lock(id)) {
            if (Files.exists(directory.resolve("complete.json"))) throw new ResponseStatusException(CONFLICT);
            Files.write(directory.resolve("captions.srt"), bytes);
        }
    }

    String complete(String id) throws IOException {
        Path directory = uploadFolder(id);
        synchronized (lock(id)) {
            Status status = status(id);
            if (status.videoId() != null) return status.videoId();
            if (status.received().size() != status.input().chunks()) {
                throw new ResponseStatusException(CONFLICT, "Complete the missing chunks first.");
            }
            Path assembled = Files.createTempFile(directory, "assembled-", ".tmp");
            try {
                MessageDigest hash = digest();
                try (var raw = Files.newOutputStream(assembled); var output = new DigestOutputStream(raw, hash)) {
                    for (Part part : status.received()) {
                        MessageDigest partDigest = digest();
                        try (var in = new DigestInputStream(Files.newInputStream(
                                directory.resolve(part.number() + ".part")), partDigest)) {
                            in.transferTo(output);
                        }
                        if (!hex(partDigest.digest()).equals(part.sha256())) {
                            Files.delete(directory.resolve(part.number() + ".sha256"));
                            throw new ResponseStatusException(CONFLICT, "A stored chunk is damaged. Resume the upload.");
                        }
                    }
                }
                byte[] videoHash = hash.digest();
                Path captions = directory.resolve("captions.srt");
                byte[] subtitleHash = Files.isRegularFile(captions) ? digest().digest(Files.readAllBytes(captions)) : new byte[0];
                MessageDigest key = digest();
                key.update(videoHash);
                String videoId = hex(key.digest(subtitleHash));
                // A separate lock protects commits from different upload sessions of the same input.
                synchronized (videos) {
                    Path dest = Files.createDirectories(videos.resolve(videoId));
                    if (!Files.exists(dest.resolve("input.json"))) {
                        move(assembled, dest.resolve("video.mp4"));
                        if (subtitleHash.length > 0) Files.copy(captions, dest.resolve("captions.srt"), StandardCopyOption.REPLACE_EXISTING);
                        writeJson(dest, "input.json", Map.of("upload", status.input(), "sha256", hex(videoHash)));
                    }
                }
                writeJson(directory, "complete.json", Map.of("videoId", videoId));
                admission.clearReceipts(id);
                for (Part part : status.received()) {
                    Files.deleteIfExists(directory.resolve(part.number() + ".part"));
                    Files.deleteIfExists(directory.resolve(part.number() + ".sha256"));
                }
                return videoId;
            } finally {
                Files.deleteIfExists(assembled);
            }
        }
    }

    Path videoFolder(String id) {
        if (!id.matches("[a-f0-9]{64}")) throw new ResponseStatusException(NOT_FOUND);
        Path path = videos.resolve(id);
        if (!Files.isRegularFile(path.resolve("input.json"))) throw new ResponseStatusException(NOT_FOUND);
        return path;
    }

    private Receipt receipt(Path directory) throws IOException {
        return json.readValue(directory.resolve("input.json").toFile(), Receipt.class);
    }

    private Path uploadFolder(String id) {
        if (!id.matches("[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}")) {
            throw new ResponseStatusException(NOT_FOUND);
        }
        Path folder = uploads.resolve(id);
        if (!Files.isRegularFile(folder.resolve("input.json"))) throw new ResponseStatusException(NOT_FOUND);
        return folder;
    }

    private Object lock(String id) { return locks[Math.floorMod(id.hashCode(), locks.length)]; }

    private void writeJson(Path directory, String filename, Object content) throws IOException {
        Path temp = Files.createTempFile(directory, "state-", ".tmp");
        try {
            json.writeValue(temp.toFile(), content);
            move(temp, directory.resolve(filename));
        } finally {
            Files.deleteIfExists(temp);
        }
    }

    private static void move(Path from, Path to) throws IOException {
        Files.move(from, to, StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
    }

    private static MessageDigest digest() {
        try { return MessageDigest.getInstance("SHA-256"); }
        catch (NoSuchAlgorithmException impossible) { throw new IllegalStateException(impossible); }
    }

    private static String hex(byte[] bytes) { return HexFormat.of().formatHex(bytes); }
}
