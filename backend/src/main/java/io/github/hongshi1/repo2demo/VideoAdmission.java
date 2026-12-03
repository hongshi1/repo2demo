package io.github.hongshi1.repo2demo;

import jakarta.annotation.PreDestroy;
import org.redisson.Redisson;
import org.redisson.api.RScript;
import org.redisson.api.RMap;
import org.redisson.api.RLock;
import org.redisson.api.RedissonClient;
import org.redisson.client.codec.StringCodec;
import org.redisson.config.Config;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import org.springframework.web.server.ResponseStatusException;

import java.util.List;
import java.util.Map;
import java.time.Duration;

import static org.springframework.http.HttpStatus.SERVICE_UNAVAILABLE;

@Component
final class VideoAdmission {
    private static final String TOKEN_BUCKET = """
            local clock = redis.call('TIME')
            local now = tonumber(clock[1]) * 1000 + math.floor(tonumber(clock[2]) / 1000)
            local capacity = tonumber(ARGV[1])
            local interval = tonumber(ARGV[2])
            local old = redis.call('HMGET', KEYS[1], 'tokens', 'updated')
            local tokens = tonumber(old[1]) or capacity
            local last = tonumber(old[2]) or now
            tokens = math.min(capacity, tokens + math.max(0, now - last) / interval)
            local allowed = 0
            if tokens >= 1 then
              tokens = tokens - 1
              allowed = 1
            end
            redis.call('HSET', KEYS[1], 'tokens', tostring(tokens), 'updated', tostring(now))
            redis.call('PEXPIRE', KEYS[1], (capacity + 1) * interval)
            return allowed
            """;
    private final RedissonClient redis;

    VideoAdmission(@Value("${REPO2DEMO_REDIS_URL:}") String address) {
        if (address.isBlank()) {
            redis = null;
        } else {
            Config config = new Config();
            config.useSingleServer().setAddress(address).setConnectionMinimumIdleSize(1)
                    .setConnectionPoolSize(8).setRetryAttempts(1).setTimeout(2000);
            redis = Redisson.create(config);
        }
    }

    boolean allow(String operation) {
        if (redis == null) return true;
        String key = "repo2demo:video:budget:" + operation;
        int capacity = switch (operation) {
            case "query" -> 4;
            case "model" -> 6;
            default -> 8;
        };
        long interval = switch (operation) {
            case "query" -> 5000;
            case "model" -> 2500;
            default -> 10000;
        };
        try {
            Number result = redis.getScript(StringCodec.INSTANCE).eval(
                    RScript.Mode.READ_WRITE, TOKEN_BUCKET, RScript.ReturnType.INTEGER,
                    List.of(key), Integer.toString(capacity), Long.toString(interval));
            return result.intValue() == 1;
        } catch (RuntimeException unavailable) {
            throw new ResponseStatusException(SERVICE_UNAVAILABLE, "Redis admission is unavailable.", unavailable);
        }
    }

    Map<String, String> receipts(String uploadId) {
        return redis == null ? Map.of() : receiptMap(uploadId).readAllMap();
    }

    boolean enabled() { return redis != null; }

    RLock processingLock(String videoId) { return redis.getLock("repo2demo:video:job:" + videoId); }

    void rememberChunk(String uploadId, int index, String checksum) {
        if (redis != null) {
            RMap<String, String> receipts = receiptMap(uploadId);
            receipts.fastPut(Integer.toString(index), checksum);
            receipts.expire(Duration.ofDays(1));
        }
    }

    void clearReceipts(String uploadId) {
        if (redis != null) receiptMap(uploadId).delete();
    }

    private RMap<String, String> receiptMap(String uploadId) {
        return redis.getMap("repo2demo:upload:" + uploadId + ":chunks", StringCodec.INSTANCE);
    }

    @PreDestroy
    void stop() {
        if (redis != null) redis.shutdown();
    }
}
