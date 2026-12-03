package io.github.hongshi1.repo2demo;

import io.minio.*;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;

@Component
final class VideoObjectStore {
    private final MinioClient client;
    private final String bucket;

    VideoObjectStore(@Value("${REPO2DEMO_MINIO_URL:}") String url,
                     @Value("${REPO2DEMO_MINIO_USER:}") String user,
                     @Value("${REPO2DEMO_MINIO_PASSWORD:}") String password,
                     @Value("${REPO2DEMO_MINIO_BUCKET:repo2demo}") String bucket) {
        this.bucket = bucket;
        this.client = url.isBlank() ? null : MinioClient.builder()
                .endpoint(url).credentials(user, password).build();
        if (client != null) client.setTimeout(5000, 120000, 120000);
    }

    void save(String id, Path folder, List<String> files) throws IOException {
        if (client == null) return;
        try {
            var bucketArgs = BucketExistsArgs.builder().bucket(bucket).build();
            if (!client.bucketExists(bucketArgs)) {
                try {
                    client.makeBucket(MakeBucketArgs.builder().bucket(bucket).build());
                } catch (Exception concurrentCreate) {
                    if (!client.bucketExists(bucketArgs)) throw concurrentCreate;
                }
            }
            List<String> artifacts = new ArrayList<>(files);
            Path frames = folder.resolve("frames");
            if (Files.isDirectory(frames)) {
                try (var images = Files.list(frames)) {
                    images.filter(Files::isRegularFile)
                            .map(path -> path.getFileName().toString())
                            .filter(name -> name.matches("[0-9]{5}\\.jpg"))
                            .sorted().map(name -> "frames/" + name).forEach(artifacts::add);
                }
            }
            for (String name : artifacts) {
                Path source = folder.resolve(name);
                if (!Files.isRegularFile(source)) continue;
                client.uploadObject(UploadObjectArgs.builder().bucket(bucket).object(id + "/" + name)
                        .filename(source.toString()).build());
            }
        } catch (Exception failed) {
            throw new IOException("Could not save video artifacts to MinIO", failed);
        }
    }
}
