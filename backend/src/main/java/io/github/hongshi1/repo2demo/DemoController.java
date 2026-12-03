package io.github.hongshi1.repo2demo;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.annotation.PreDestroy;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.core.io.FileSystemResource;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.http.ResponseEntity;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.LinkOption;
import java.nio.file.Path;
import java.util.*;
import java.util.concurrent.*;

@RestController
@RequestMapping("/api/demos")
public class DemoController {
    private static final Map<String, String> MEDIA_TYPES = Map.of(
        "tutorial.mp4", "video/mp4", "recording.webm", "video/webm",
        "trace.zip", "application/zip", "captions.srt", "text/plain",
        "repo-manifest.json", "application/json", "demo-plan.json", "application/json",
        "verification.json", "application/json", "demovie-flow.json", "application/json");
    private final Path project;
    private final Path config;
    private final Path runs;
    private final ObjectMapper json;
    private final RecordingAnalysis analysis;
    private final ExecutorService jobs = new ThreadPoolExecutor(
        1, 1, 0, TimeUnit.SECONDS, new ArrayBlockingQueue<>(4));
    private final Map<String, Process> processes = new ConcurrentHashMap<>();
    private final Set<String> active = ConcurrentHashMap.newKeySet();

    public DemoController(@Value("${repo2demo.project:.}") String root,
                          @Value("${repo2demo.config:demo.config.json}") String configFile,
                          ObjectMapper json, RecordingAnalysis analysis) throws IOException {
        this.project = Path.of(root).toAbsolutePath().normalize();
        this.config = project.resolve(configFile);
        this.runs = project.resolve("runs");
        this.json = json;
        this.analysis = analysis;
        Files.createDirectories(runs);
    }

    record Request(String goal) {}

    @PostMapping(consumes = MediaType.APPLICATION_JSON_VALUE)
    @ResponseStatus(HttpStatus.ACCEPTED)
    public Map<String, String> create(@RequestBody Request request) throws IOException {
        String goal = request.goal();
        if (goal == null || goal.isBlank() || goal.length() > 300) {
            throw new ResponseStatusException(HttpStatus.BAD_REQUEST, "Provide a goal of up to 300 characters.");
        }
        String id = UUID.randomUUID().toString();
        Path dir = runs.resolve(id);
        Files.createDirectory(dir);
        json.writeValue(dir.resolve("request.json").toFile(), Map.of("goal", goal.trim()));
        active.add(id);
        try {
            jobs.submit(() -> run(id, goal.trim(), dir));
        } catch (RejectedExecutionException busy) {
            active.remove(id);
            Files.delete(dir.resolve("request.json"));
            Files.delete(dir);
            throw new ResponseStatusException(HttpStatus.TOO_MANY_REQUESTS, "The demo queue is full.");
        }
        return Map.of("id", id);
    }

    @GetMapping("/{id}")
    public Map<String, Object> get(@PathVariable String id) throws IOException {
        Path dir = runFolder(id);
        Map<String, Object> result = new LinkedHashMap<>();
        result.put("id", id);
        JsonNode state = read(dir, "status.json");
        result.put("stage", state == null ? (active.contains(id) ? "queued" : "interrupted") : state.path("stage").asText());
        if (!active.contains(id) && state != null && !Set.of("done", "failed").contains(result.get("stage"))) {
            result.put("stage", "interrupted");
        }
        if (state != null && state.has("error")) result.put("error", state.path("error").asText());
        JsonNode plan = read(dir, "demo-plan.json");
        if (plan != null) result.put("plan", plan);
        JsonNode verification = read(dir, "verification.json");
        if (verification != null) result.put("verification", verification);
        JsonNode receipt = read(dir, "analysis.json");
        if (receipt != null) result.put("analysisId", receipt.path("id").asText());
        result.put("artifacts", MEDIA_TYPES.keySet().stream().filter(name -> Files.isRegularFile(dir.resolve(name))).sorted().toList());
        return result;
    }

    @PostMapping("/{id}/analysis")
    @ResponseStatus(HttpStatus.ACCEPTED)
    public Map<String, String> analyze(@PathVariable String id) throws IOException {
        Path dir = runFolder(id);
        JsonNode state = read(dir, "status.json");
        JsonNode verification = read(dir, "verification.json");
        if (state == null || !"done".equals(state.path("stage").asText())
                || verification == null || !"passed".equals(verification.path("result").asText())) {
            throw new ResponseStatusException(HttpStatus.CONFLICT, "The recording must finish and pass verification.");
        }
        return Map.of("id", analysis.submitVerifiedRecording(dir));
    }

    @GetMapping("/{id}/files/{name}")
    public ResponseEntity<FileSystemResource> file(@PathVariable String id, @PathVariable String name) {
        String media = MEDIA_TYPES.get(name);
        if (media == null) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        return resource(runFolder(id).resolve(name), media);
    }

    @GetMapping("/{id}/evidence/{step}")
    public ResponseEntity<FileSystemResource> evidence(@PathVariable String id, @PathVariable int step) {
        if (step < 1 || step > 12) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        return resource(runFolder(id).resolve("evidence/step-" + step + ".png"), "image/png");
    }

    private static ResponseEntity<FileSystemResource> resource(Path path, String type) {
        if (!Files.isRegularFile(path)) throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        return ResponseEntity.ok().contentType(MediaType.parseMediaType(type)).body(new FileSystemResource(path));
    }

    private JsonNode read(Path dir, String name) throws IOException {
        Path path = dir.resolve(name);
        if (!Files.isRegularFile(path, LinkOption.NOFOLLOW_LINKS)) return null;
        return json.readTree(path.toFile());
    }

    private Path runFolder(String id) {
        try {
            if (!UUID.fromString(id).toString().equals(id)) throw new IllegalArgumentException();
        } catch (IllegalArgumentException invalid) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
        Path dir = runs.resolve(id);
        if (!Files.isDirectory(dir, LinkOption.NOFOLLOW_LINKS)
                || !Files.isRegularFile(dir.resolve("request.json"), LinkOption.NOFOLLOW_LINKS)) {
            throw new ResponseStatusException(HttpStatus.NOT_FOUND);
        }
        return dir;
    }

    private void run(String id, String goal, Path dir) {
        Process child = null;
        try {
            child = new ProcessBuilder("node", "worker/run.mjs", config.toString(), goal, dir.toString())
                .directory(project.toFile())
                .redirectErrorStream(true).redirectOutput(dir.resolve("worker.log").toFile()).start();
            processes.put(id, child);
            if (!child.waitFor(6, TimeUnit.MINUTES)) {
                terminate(child);
                failure(dir, "The demo exceeded its execution time limit.");
            } else if (child.exitValue() != 0) {
                JsonNode state = read(dir, "status.json");
                if (state == null || !state.path("stage").asText().equals("failed")) {
                    failure(dir, "The worker exited before completing the demo.");
                }
            }
        } catch (InterruptedException stopped) {
            if (child != null) terminate(child);
            Thread.currentThread().interrupt();
        } catch (IOException error) {
            failure(dir, "Could not start the local runner. Check the project directory and Node installation.");
        } finally {
            processes.remove(id);
            active.remove(id);
        }
    }

    private void failure(Path dir, String message) {
        try {
            json.writeValue(dir.resolve("status.json").toFile(), Map.of("stage", "failed", "error", message));
        } catch (IOException ignored) { /* The run will remain interrupted if storage is unavailable. */ }
    }

    private static void terminate(Process process) {
        process.descendants().forEach(ProcessHandle::destroyForcibly);
        process.destroyForcibly();
    }

    @PreDestroy
    void stop() {
        jobs.shutdownNow();
        processes.values().forEach(DemoController::terminate);
    }
}
