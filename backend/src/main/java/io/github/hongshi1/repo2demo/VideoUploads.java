package io.github.hongshi1.repo2demo;

import com.fasterxml.jackson.databind.ObjectMapper;
import org.springframework.web.server.ResponseStatusException;

import java.io.*;
import java.nio.channels.FileChannel;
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
                Path captions = directory.resolve("captions.srt");
                byte[] subtitles = Files.isRegularFile(captions) ? Files.readAllBytes(captions) : new byte[0];
                String videoId = publish(assembled, hash.digest(), subtitles, status.input());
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

    String importRecording(Path run) throws IOException {
        String runId = run.getFileName().toString();
        Path source = run.resolve("tutorial.mp4");
        Path captions = run.resolve("captions.srt");
        if (!Files.isRegularFile(source, LinkOption.NOFOLLOW_LINKS)
                || !Files.isRegularFile(captions, LinkOption.NOFOLLOW_LINKS)) {
            throw new ResponseStatusException(CONFLICT, "The verified video and subtitles are required.");
        }
        long size = Files.size(source);
        long subtitleSize = Files.size(captions);
        if (size < 1 || size > MAX_VIDEO_BYTES || subtitleSize < 1 || subtitleSize > MAX_SUBTITLE_BYTES) {
            throw new ResponseStatusException(UNPROCESSABLE_ENTITY, "The recording files exceed the supported size limits.");
        }
        synchronized (lock(runId)) {
            Path receipt = run.resolve("analysis.json");
            if (Files.isRegularFile(receipt, LinkOption.NOFOLLOW_LINKS)) {
                String id = json.readTree(receipt.toFile()).path("id").asText();
                if (id.matches("[a-f0-9]{64}") && Files.isRegularFile(videos.resolve(id).resolve("input.json"))) return id;
            }
            Path staged = Files.createTempFile(uploads, "recording-", ".tmp");
            try {
                byte[] subtitles = Files.readAllBytes(captions);
                MessageDigest hash = digest();
                try (var in = new DigestInputStream(Files.newInputStream(source), hash)) {
                    if (Files.copy(in, staged, StandardCopyOption.REPLACE_EXISTING) != size) {
                        throw new IOException("Recording size changed while importing.");
                    }
                }
                Receipt input = new Receipt("tutorial.mp4", size, Math.toIntExact((size + CHUNK_BYTES - 1) / CHUNK_BYTES));
                String id = publish(staged, hash.digest(), subtitles, input);
                Path origins = Files.createDirectories(videos.resolve(id).resolve("recordings"));
                writeJson(origins, runId + ".json", Map.of("runId", runId));
                writeJson(run, "analysis.json", Map.of("id", id));
                return id;
            } finally {
                Files.deleteIfExists(staged);
            }
        }
    }

    List<String> recordings(Path folder) throws IOException {
        Path origins = folder.resolve("recordings");
        if (!Files.isDirectory(origins)) return List.of();
        try (var files = Files.list(origins)) {
            return files.map(path -> path.getFileName().toString())
                    .filter(name -> name.endsWith(".json"))
                    .map(name -> name.substring(0, name.length() - 5)).sorted().toList();
        }
    }

    private String publish(Path staged, byte[] videoHash, byte[] subtitles, Receipt input) throws IOException {
        MessageDigest key = digest();
        key.update(videoHash);
        String id = hex(key.digest(subtitles.length == 0 ? new byte[0] : digest().digest(subtitles)));
        // All publishers sharing the media volume commit input.json only after both media files are complete.
        synchronized (videos) {
            try (var channel = FileChannel.open(videos.resolve(".publish.lock"),
                    StandardOpenOption.CREATE, StandardOpenOption.WRITE); var ignored = channel.lock()) {
                Path dest = Files.createDirectories(videos.resolve(id));
                if (!Files.isRegularFile(dest.resolve("input.json"))) {
                    move(staged, dest.resolve("video.mp4"));
                    if (subtitles.length > 0) Files.write(dest.resolve("captions.srt"), subtitles);
                    writeJson(dest, "input.json", Map.of("upload", input, "sha256", hex(videoHash)));
                }
            }
        }
        return id;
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
