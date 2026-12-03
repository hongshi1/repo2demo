package io.github.hongshi1.repo2demo;

import java.io.IOException;
import java.nio.file.Path;

interface RecordingAnalysis {
    String submitVerifiedRecording(Path run) throws IOException;
}
