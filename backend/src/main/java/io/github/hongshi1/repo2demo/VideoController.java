package io.github.hongshi1.repo2demo;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import jakarta.annotation.PostConstruct;
import jakarta.servlet.http.HttpServletRequest;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.io.FileSystemResource;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;
import java.nio.file.*;
import java.util.*;
import java.util.concurrent.*;

import static org.springframework.http.HttpStatus.*;

@RestController
@RequestMapping("/api/video")
public class VideoController implements RecordingAnalysis {
    private final ObjectMapper json;
    private final Path project;
    private final String python;
    private final VideoUploads uploads;
    private final VideoAdmission admission;
    private final VideoBroker broker;
    private final VideoJobLedger ledger;
    private final VideoObjectStore objects;
    private final VideoClaims claims;
    private final VideoCuts cuts;
    private final ExecutorService jobs = new ThreadPoolExecutor(
            1, 1, 0, TimeUnit.SECONDS, new ArrayBlockingQueue<>(4));
    private final Set<String> active = ConcurrentHashMap.newKeySet();
    private final Semaphore querySlots = new Semaphore(2);
    private final Set<Process> children = ConcurrentHashMap.newKeySet();

    public VideoController(@Value("${repo2demo.project:.}") String root,
                           @Value("${repo2demo.python:python}") String python,
                           @Value("${REPO2DEMO_MEDIA_ROOT:}") String storage,
                           ObjectMapper json, VideoAdmission admission,
                           VideoBroker broker, VideoJobLedger ledger, VideoObjectStore objects,
                           VideoClaims claims) throws IOException {
        this.json = json;
        this.project = Path.of(root).toAbsolutePath().normalize();
        this.python = python;
        Path data = storage.isBlank() ? project.resolve("runs").resolve("media") : Path.of(storage).toAbsolutePath();
        this.uploads = new VideoUploads(data, json, admission);
        this.admission = admission;
        this.broker = broker;
        this.ledger = ledger;
        this.objects = objects;
        this.claims = claims;
        this.cuts = new VideoCuts(json, (source, plan, work, output) ->
                execute("media/render_cut.py", List.of("--source", source.toString(), "--plan", plan.toString(),
                        "--output", output.toString()), work.resolve("render-output.log"), work.resolve("render-error.log"), 600));
    }

    @PostConstruct
    void start() throws Exception {
        if (broker.enabled() && (!admission.enabled() || !ledger.enabled())) {
            throw new IllegalStateException("RocketMQ video mode requires Redis and MySQL");
        }
        broker.start(this::consume);
    }

    record UploadRequest(String name, long size) {}
    record QueryRequest(String question) {}

    @Override
    public String submitVerifiedRecording(Path run) throws IOException {
        String id = uploads.importRecording(run);
        enqueue(id);
        return id;
    }

    @PostMapping("/uploads")
    @ResponseStatus(CREATED)
    public VideoUploads.Status create(@RequestBody UploadRequest request) throws IOException {
        if (!admission.allow("upload")) throw new ResponseStatusException(TOO_MANY_REQUESTS, "Upload budget exhausted.");
        return uploads.create(request.name(), request.size());
    }

    @GetMapping("/uploads/{id}")
    public VideoUploads.Status upload(@PathVariable String id) throws IOException {
        return uploads.status(id);
    }

    @PutMapping(value = "/uploads/{id}/chunks/{number}", consumes = MediaType.APPLICATION_OCTET_STREAM_VALUE)
    @ResponseStatus(NO_CONTENT)
    public void chunk(@PathVariable String id, @PathVariable int number,
                      @RequestHeader("X-Chunk-Sha256") String hash, HttpServletRequest request) throws IOException {
        uploads.put(id, number, hash, request.getInputStream());
    }

    @PutMapping(value = "/uploads/{id}/subtitles", consumes = MediaType.APPLICATION_OCTET_STREAM_VALUE)
    @ResponseStatus(NO_CONTENT)
    public void subtitles(@PathVariable String id, HttpServletRequest request) throws IOException {
        uploads.putSubtitles(id, request.getInputStream());
    }

    @PostMapping("/uploads/{id}/complete")
    @ResponseStatus(ACCEPTED)
    public Map<String, String> complete(@PathVariable String id) throws IOException {
        String videoId = uploads.complete(id);
        enqueue(videoId);
        return Map.of("id", videoId);
    }

    @PostMapping("/{id}/resume")
    @ResponseStatus(ACCEPTED)
    public Map<String, String> resume(@PathVariable String id) throws IOException {
        enqueue(id);
        return Map.of("id", id);
    }

    @GetMapping("/{id}")
    public Map<String, Object> status(@PathVariable String id) throws IOException {
        Path folder = uploads.videoFolder(id);
        JsonNode state = state(folder);
        String stage = state == null ? "queued" : state.path("stage").asText();
        if (broker.enabled()) {
            String persisted = ledger.stage(id);
            if ("running".equals(persisted) && "done".equals(stage)) stage = "archiving";
            if ("running".equals(persisted) && !admission.processingLock(id).isLocked()) stage = "interrupted";
            if ("queued".equals(persisted) || "failed".equals(persisted)) stage = persisted;
        } else if (!active.contains(id) && !Set.of("done", "failed").contains(stage)) {
            stage = "interrupted";
        }
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("id", id);
        result.put("stage", stage);
        result.put("input", json.readTree(folder.resolve("input.json").toFile()));
        result.put("recordingIds", uploads.recordings(folder));
        if (state != null) result.put("progress", state);
        if ("done".equals(stage)) {
            JsonNode context = json.readTree(folder.resolve("video-context.json").toFile());
            result.put("overview", context.path("overview"));
            result.put("sourceCounts", context.path("source_counts"));
            result.put("duration", context.path("metadata").path("duration"));
            result.put("retrieval", context.path("retrieval"));
        }
        return result;
    }

    @GetMapping("/{id}/files/{name}")
    public ResponseEntity<FileSystemResource> file(@PathVariable String id, @PathVariable String name) {
        String type = switch (name) {
            case "video.mp4" -> "video/mp4";
            case "video-context.json" -> "application/json";
            default -> throw new ResponseStatusException(NOT_FOUND);
        };
        return resource(uploads.videoFolder(id).resolve(name), type);
    }

    @GetMapping("/{id}/frames/{name}")
    public ResponseEntity<FileSystemResource> frame(@PathVariable String id, @PathVariable String name) {
        if (!name.matches("(?:[0-9]{5}|verify-[0-9]{6})\\.jpg")) throw new ResponseStatusException(NOT_FOUND);
        return resource(uploads.videoFolder(id).resolve("frames").resolve(name), "image/jpeg");
    }

    @GetMapping("/{id}/cut")
    public VideoCuts.View cut(@PathVariable String id) throws IOException {
        return cuts.view(uploads.videoFolder(id));
    }

    @PutMapping(value = "/{id}/cut", consumes = MediaType.APPLICATION_JSON_VALUE)
    public VideoCuts.View saveCut(@PathVariable String id, @RequestBody JsonNode request) throws IOException {
        return cuts.save(uploads.videoFolder(id), request);
    }

    @PostMapping(value = "/{id}/cut/export", consumes = MediaType.APPLICATION_JSON_VALUE)
    public VideoCuts.Export exportCut(@PathVariable String id, @RequestBody JsonNode request) throws IOException {
        return cuts.export(uploads.videoFolder(id), request);
    }

    @GetMapping("/{id}/cut/exports/{revision}/{name}")
    public ResponseEntity<FileSystemResource> cutArtifact(@PathVariable String id, @PathVariable long revision,
                                                          @PathVariable String name) {
        Path artifact = cuts.artifact(uploads.videoFolder(id), revision, name);
        return resource(artifact, name.equals("video.mp4") ? "video/mp4" : "application/json");
    }

    @PostMapping(value = "/{id}/query", consumes = MediaType.APPLICATION_JSON_VALUE)
    public JsonNode query(@PathVariable String id, @RequestBody QueryRequest request) throws IOException {
        String question = request.question();
        if (question == null || question.isBlank() || question.length() > 500) {
            throw new ResponseStatusException(BAD_REQUEST, "Enter a question up to 500 characters.");
        }
        Path folder = uploads.videoFolder(id);
        JsonNode state = state(folder);
        if (state == null || !state.path("stage").asText().equals("done")) {
            throw new ResponseStatusException(CONFLICT, "VideoContext is not ready.");
        }
        if (!querySlots.tryAcquire()) throw new ResponseStatusException(TOO_MANY_REQUESTS, "Query workers are busy.");
        Path result = null;
        Path stderr = null;
        try {
            if (!admission.allow("query")) throw new ResponseStatusException(TOO_MANY_REQUESTS, "Query budget exhausted.");
            result = Files.createTempFile(folder, "query-", ".json");
            stderr = Files.createTempFile(folder, "query-", ".log");
            execute(List.of("query", folder.toString(), "--question=" + question), result, stderr, 90);
            return claims.review(question, json.readTree(result.toFile()));
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            throw new ResponseStatusException(SERVICE_UNAVAILABLE, "Query was interrupted.");
        } catch (IOException failure) {
            throw new ResponseStatusException(BAD_GATEWAY, "Evidence retrieval failed.", failure);
        } finally {
            querySlots.release();
            if (result != null) Files.deleteIfExists(result);
            if (stderr != null) Files.deleteIfExists(stderr);
        }
    }

    private synchronized void enqueue(String id) throws IOException {
        Path folder = uploads.videoFolder(id);
        if (broker.enabled()) {
            if ("done".equals(ledger.stage(id))) return;
            ledger.schedule(id);
            try {
                broker.publish(id);
            } catch (InterruptedException interrupted) {
                Thread.currentThread().interrupt();
                throw new ResponseStatusException(SERVICE_UNAVAILABLE, "Job submission interrupted", interrupted);
            } catch (Exception unavailable) {
                throw new ResponseStatusException(SERVICE_UNAVAILABLE, "Job pending. Resume to resend.", unavailable);
            }
            return;
        }
        if (active.contains(id)) return;
        if (Files.isRegularFile(folder.resolve("video-context.json"))) {
            JsonNode existing = state(folder);
            if (existing != null && existing.path("stage").asText().equals("done")) return;
        }
        writeStatus(folder, Map.of("stage", "queued"));
        active.add(id);
        try {
            jobs.submit(() -> {
                try {
                    index(folder);
                } catch (InterruptedException interrupted) {
                    Thread.currentThread().interrupt();
                } catch (IOException failure) {
                    fail(folder);
                } finally {
                    active.remove(id);
                }
            });
        } catch (RejectedExecutionException busy) {
            active.remove(id);
            writeStatus(folder, Map.of("stage", "interrupted", "error", "Queue full. Resume later."));
            throw new ResponseStatusException(TOO_MANY_REQUESTS, "Video queue is full.");
        }
    }

    private boolean consume(String id) {
        var lock = admission.processingLock(id);
        if (!lock.tryLock()) return false;
        try {
            String stage = ledger.stage(id);
            if (stage == null || Set.of("done", "failed").contains(stage)) return true;
            Path folder = uploads.videoFolder(id);
            ledger.begin(id);
            JsonNode saved = state(folder);
            if (saved == null || !saved.path("stage").asText().equals("done")) {
                try {
                    index(folder);
                } catch (WorkerBusy anotherAttempt) {
                    return false;
                } catch (IOException failure) {
                    fail(folder);
                    ledger.finish(id, "failed");
                    return true;
                }
            }
            objects.save(id, folder, List.of("video.mp4", "captions.srt", "video-context.json",
                    "audio-checkpoint.json", "visual-checkpoint.json", "embeddings.json"));
            ledger.finish(id, "done");
            return true;
        } catch (InterruptedException interrupted) {
            Thread.currentThread().interrupt();
            return false;
        } catch (IOException archiveFailed) {
            throw new IllegalStateException("Video worker could not read or archive " + id, archiveFailed);
        } finally {
            if (lock.isHeldByCurrentThread()) lock.unlock();
        }
    }

    private void index(Path folder) throws IOException, InterruptedException {
        execute(List.of("index", folder.toString()), folder.resolve("worker-output.json"),
                folder.resolve("worker.log"), 1800);
    }

    private void fail(Path folder) {
        try {
            JsonNode previous = state(folder);
            if (previous == null || !previous.path("stage").asText().equals("failed")) {
                writeStatus(folder, Map.of("stage", "failed", "error", "Media worker failed. Check local worker.log."));
            }
        } catch (IOException ignored) { /* status will show interrupted if the disk is unavailable. */ }
    }

    private static final class WorkerBusy extends IOException { }

    private void execute(List<String> arguments, Path stdout, Path stderr, long timeout)
            throws IOException, InterruptedException {
        execute("media/analyze.py", arguments, stdout, stderr, timeout);
    }

    private void execute(String script, List<String> arguments, Path stdout, Path stderr, long timeout)
            throws IOException, InterruptedException {
        List<String> command = new ArrayList<>(List.of(python, "-X", "utf8", script));
        command.addAll(arguments);
        Process child = new ProcessBuilder(command).directory(project.toFile())
                .redirectOutput(stdout.toFile()).redirectError(stderr.toFile()).start();
        children.add(child);
        try {
            if (!child.waitFor(timeout, TimeUnit.SECONDS)) throw new IOException("Media worker timed out.");
            if (child.exitValue() == 75) throw new WorkerBusy();
            if (child.exitValue() != 0) throw new IOException("Media worker exited " + child.exitValue());
        } finally {
            if (child.isAlive()) terminate(child);
            children.remove(child);
        }
    }

    private JsonNode state(Path folder) throws IOException {
        Path path = folder.resolve("media-status.json");
        return Files.isRegularFile(path) ? json.readTree(path.toFile()) : null;
    }

    private void writeStatus(Path folder, Map<String, String> value) throws IOException {
        Path temp = Files.createTempFile(folder, "status-", ".tmp");
        try {
            json.writeValue(temp.toFile(), value);
            Files.move(temp, folder.resolve("media-status.json"),
                    StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING);
        } finally {
            Files.deleteIfExists(temp);
        }
    }

    private static ResponseEntity<FileSystemResource> resource(Path file, String type) {
        if (!Files.isRegularFile(file)) throw new ResponseStatusException(NOT_FOUND);
        return ResponseEntity.ok().contentType(MediaType.parseMediaType(type)).body(new FileSystemResource(file));
    }

    private static void terminate(Process child) {
        child.descendants().forEach(ProcessHandle::destroyForcibly);
        child.destroyForcibly();
    }

    @PreDestroy
    void stop() {
        jobs.shutdownNow();
        children.forEach(VideoController::terminate);
    }
}
