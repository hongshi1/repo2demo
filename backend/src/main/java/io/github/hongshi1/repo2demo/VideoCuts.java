package io.github.hongshi1.repo2demo;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;
import java.io.RandomAccessFile;
import java.io.UncheckedIOException;
import java.nio.channels.FileChannel;
import java.nio.channels.FileLock;
import java.nio.channels.OverlappingFileLockException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.Semaphore;

import static java.nio.file.StandardCopyOption.ATOMIC_MOVE;
import static java.nio.file.StandardCopyOption.REPLACE_EXISTING;
import static java.nio.file.StandardOpenOption.CREATE;
import static java.nio.file.StandardOpenOption.WRITE;
import static org.springframework.http.HttpStatus.*;

final class VideoCuts {
    private static final Logger LOG = LoggerFactory.getLogger(VideoCuts.class);
    private static final int MAX_STDERR_BYTES = 2048;
    static final int MAX_CLIPS = 24;
    static final int MAX_SECONDS = 300;
    private final ObjectMapper json;
    private final Renderer renderer;
    private final Semaphore renderSlots = new Semaphore(2);

    @FunctionalInterface
    interface Renderer {
        void render(Path source, Path plan, Path work, Path output) throws IOException, InterruptedException;
    }

    VideoCuts(ObjectMapper json, Renderer renderer) {
        this.json = json;
        this.renderer = renderer;
    }

    record Evidence(String id, String source, double start, double end, String text) {}
    record Clip(String evidenceId, double start, double end) {}
    record View(long revision, List<Clip> clips, List<Evidence> evidence, double duration) {}
    record Export(long revision, String videoUrl, String manifestUrl) {}
    private record Context(double duration, Map<String, Evidence> evidence) {}
    private record SavedClip(String evidenceId, String source, String text, double start, double end) {
        Clip edit() { return new Clip(evidenceId, start, end); }
    }
    private record Snapshot(String videoId, long revision, List<SavedClip> clips) {}

    View view(Path video) throws IOException {
        Context context = context(video);
        return view(current(video), context);
    }

    View save(Path video, JsonNode request) throws IOException {
        long expected = revision(request);
        Context context = context(video);
        List<SavedClip> clips = validateClips(request.path("clips"), context);
        Path directory = Files.createDirectories(video.resolve("rough-cut"));
        try (FileChannel channel = FileChannel.open(directory.resolve("edit.lock"), CREATE, WRITE);
             FileLock ignored = lock(channel, "Another edit is being saved. Reload the cut.")) {
            Snapshot previous = current(video);
            checkRevision(previous, expected);
            Snapshot next = new Snapshot(previous.videoId(), Math.incrementExact(expected), clips);
            Path draft = Files.createTempFile(directory, "draft-", ".json");
            try {
                json.writeValue(draft.toFile(), next);
                Files.move(draft, directory.resolve("plan.json"), ATOMIC_MOVE, REPLACE_EXISTING);
            } finally {
                Files.deleteIfExists(draft);
            }
            return view(next, context);
        }
    }

    Export export(Path video, JsonNode request) throws IOException {
        long expected = revision(request);
        Snapshot plan = current(video);
        checkRevision(plan, expected);
        if (expected == 0 || plan.clips().isEmpty()) {
            throw new ResponseStatusException(CONFLICT, "Save a cut with at least one clip before exporting.");
        }
        Path exports = Files.createDirectories(video.resolve("rough-cut").resolve("exports"));
        Path target = exports.resolve(Long.toString(expected));
        String base = "/api/video/" + plan.videoId() + "/cut/exports/" + expected + "/";
        Export result = new Export(expected, base + "video.mp4", base + "manifest.json");
        if (published(target)) return result;
        try (FileChannel channel = FileChannel.open(exports.resolve(expected + ".lock"), CREATE, WRITE);
             FileLock ignored = lock(channel, "This revision is already rendering.")) {
            if (published(target)) return result;
            if (!renderSlots.tryAcquire()) throw new ResponseStatusException(TOO_MANY_REQUESTS, "Cut renderers are busy.");
            try {
                render(video, plan, exports, target);
            } finally {
                renderSlots.release();
            }
        }
        return result;
    }

    Path artifact(Path video, long revision, String name) {
        if (revision < 1 || !(name.equals("video.mp4") || name.equals("manifest.json"))) {
            throw new ResponseStatusException(NOT_FOUND);
        }
        return video.resolve("rough-cut").resolve("exports").resolve(Long.toString(revision)).resolve(name);
    }

    private void render(Path video, Snapshot plan, Path exports, Path target) throws IOException {
        Path work = Files.createTempDirectory(exports, "render-");
        try {
            Path snapshot = work.resolve("snapshot.json");
            json.writeValue(snapshot.toFile(), plan);
            Path output = work.resolve("output");
            try {
                renderer.render(video.resolve("video.mp4"), snapshot, work, output);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new ResponseStatusException(SERVICE_UNAVAILABLE, "Cut rendering was interrupted.", interrupted);
            } catch (IOException failure) {
                throw new ResponseStatusException(BAD_GATEWAY, "The video renderer could not export this cut.", failure);
            }
            if (!published(output)) throw new ResponseStatusException(BAD_GATEWAY, "Cut artifacts are incomplete.");
            Files.move(output, target, ATOMIC_MOVE);
        } catch (IOException | RuntimeException failure) {
            Throwable cause = failure.getCause() != null ? failure.getCause() : failure;
            LOG.warn("Cut export failed video={} revision={} reason={} stderr={}", plan.videoId(), plan.revision(),
                    logText(cause.toString(), 384), stderrTail(work.resolve("render-error.log")));
            throw failure;
        } finally {
            try (var paths = Files.walk(work)) {
                for (Path path : paths.sorted(Comparator.reverseOrder()).toList()) Files.deleteIfExists(path);
            } catch (IOException | UncheckedIOException | SecurityException cleanupFailure) {
                LOG.warn("Cut workspace cleanup failed video={} revision={} reason={}", plan.videoId(),
                        plan.revision(), logText(cleanupFailure.toString(), 384));
            }
        }
    }

    private static String stderrTail(Path stderr) {
        try (var file = new RandomAccessFile(stderr.toFile(), "r")) {
            long size = file.length();
            if (size == 0) return "(empty)";
            int count = (int) Math.min(size, MAX_STDERR_BYTES);
            file.seek(size - count);
            byte[] bytes = new byte[count];
            file.readFully(bytes);
            return logText(new String(bytes, StandardCharsets.UTF_8), MAX_STDERR_BYTES);
        } catch (IOException | SecurityException unavailable) {
            return "(unavailable)";
        }
    }

    private static String logText(String text, int limit) {
        return text.substring(0, Math.min(text.length(), limit)).replaceAll("[\\p{Cntrl}\\p{Zl}\\p{Zp}]+", " ").strip();
    }

    private Context context(Path video) throws IOException {
        Path state = video.resolve("media-status.json");
        Path index = video.resolve("video-context.json");
        if (!Files.isRegularFile(state) || !json.readTree(state.toFile()).path("stage").asText().equals("done")
                || !Files.isRegularFile(index)) {
            throw new ResponseStatusException(CONFLICT, "VideoContext is not ready.");
        }
        JsonNode data = json.readTree(index.toFile());
        double duration = data.path("metadata").path("duration").asDouble(Double.NaN);
        if (!Double.isFinite(duration) || duration <= 0) throw new IOException("Invalid indexed duration.");
        Map<String, Evidence> rows = new LinkedHashMap<>();
        for (JsonNode row : data.path("evidence")) {
            String id = row.path("id").asText();
            double start = Math.max(0, row.path("start").asDouble(Double.NaN));
            double end = Math.min(duration, row.path("end").asDouble(Double.NaN));
            if (id.matches("E[0-9]{4,}") && start < end) {
                rows.put(id, new Evidence(id, row.path("source").asText(), start, end, row.path("text").asText()));
            }
        }
        return new Context(duration, rows);
    }

    private List<SavedClip> validateClips(JsonNode input, Context context) {
        if (!input.isArray() || input.size() > MAX_CLIPS) {
            throw new ResponseStatusException(BAD_REQUEST, "Provide an ordered array of up to 24 clips.");
        }
        List<SavedClip> result = new ArrayList<>(input.size());
        double total = 0;
        for (JsonNode candidate : input) {
            Evidence evidence = context.evidence().get(candidate.path("evidenceId").asText());
            JsonNode from = candidate.path("start");
            JsonNode to = candidate.path("end");
            double start = from.asDouble(Double.NaN);
            double end = to.asDouble(Double.NaN);
            if (evidence == null || !from.isNumber() || !to.isNumber() || !Double.isFinite(start)
                    || !Double.isFinite(end) || start < 0 || end <= start || end > context.duration()
                    || start >= evidence.end() || end <= evidence.start()) {
                throw new ResponseStatusException(BAD_REQUEST,
                        "Each clip must fit the video and overlap its indexed evidence.");
            }
            total += end - start;
            result.add(new SavedClip(evidence.id(), evidence.source(), evidence.text(), start, end));
        }
        if (total > MAX_SECONDS + 1e-8) {
            throw new ResponseStatusException(BAD_REQUEST, "A cut may contain up to 300 seconds of footage.");
        }
        return result;
    }

    private Snapshot current(Path video) throws IOException {
        Path plan = video.resolve("rough-cut").resolve("plan.json");
        return Files.isRegularFile(plan) ? json.readValue(plan.toFile(), Snapshot.class)
                : new Snapshot(video.getFileName().toString(), 0, List.of());
    }

    private static View view(Snapshot plan, Context context) {
        return new View(plan.revision(), plan.clips().stream().map(SavedClip::edit).toList(),
                List.copyOf(context.evidence().values()), context.duration());
    }

    private static long revision(JsonNode request) {
        JsonNode value = request.path("revision");
        if (!value.isIntegralNumber() || !value.canConvertToLong() || value.longValue() < 0) {
            throw new ResponseStatusException(BAD_REQUEST, "Provide a nonnegative integer revision.");
        }
        return value.longValue();
    }

    private static void checkRevision(Snapshot plan, long expected) {
        if (plan.revision() != expected) {
            throw new ResponseStatusException(CONFLICT, "The cut has changed. Reload before continuing.");
        }
    }

    private static FileLock lock(FileChannel channel, String busyMessage) throws IOException {
        try {
            FileLock held = channel.tryLock();
            if (held != null) return held;
        } catch (OverlappingFileLockException busy) {
            // Another request in this JVM already holds the OS file lock.
        }
        throw new ResponseStatusException(CONFLICT, busyMessage);
    }

    private static boolean published(Path directory) {
        return Files.isRegularFile(directory.resolve("video.mp4"))
                && Files.isRegularFile(directory.resolve("manifest.json"));
    }
}
