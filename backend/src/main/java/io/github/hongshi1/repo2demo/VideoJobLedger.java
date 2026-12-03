package io.github.hongshi1.repo2demo;

import com.baomidou.mybatisplus.core.MybatisConfiguration;
import com.baomidou.mybatisplus.core.MybatisSqlSessionFactoryBuilder;
import org.apache.ibatis.annotations.Insert;
import org.apache.ibatis.annotations.Param;
import org.apache.ibatis.annotations.Select;
import org.apache.ibatis.annotations.Update;
import org.apache.ibatis.datasource.pooled.PooledDataSource;
import org.apache.ibatis.mapping.Environment;
import org.apache.ibatis.session.SqlSessionFactory;
import org.apache.ibatis.transaction.jdbc.JdbcTransactionFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;
import jakarta.annotation.PreDestroy;

import java.sql.SQLException;
import java.util.function.Function;

@Component
final class VideoJobLedger {
    private final PooledDataSource dataSource;
    private final SqlSessionFactory sessions;

    VideoJobLedger(@Value("${REPO2DEMO_MYSQL_URL:}") String url,
                   @Value("${REPO2DEMO_MYSQL_USER:repo2demo}") String user,
                   @Value("${REPO2DEMO_MYSQL_PASSWORD:}") String password) throws SQLException {
        if (url.isBlank()) {
            dataSource = null;
            sessions = null;
            return;
        }
        dataSource = new PooledDataSource("com.mysql.cj.jdbc.Driver", url, user, password);
        try (var connection = dataSource.getConnection(); var statement = connection.createStatement()) {
            statement.execute("""
                    CREATE TABLE IF NOT EXISTS video_job (
                      video_id CHAR(64) PRIMARY KEY,
                      stage VARCHAR(16) NOT NULL,
                      attempts INT NOT NULL DEFAULT 0,
                      updated_at TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                        ON UPDATE CURRENT_TIMESTAMP(3)
                    )
                    """);
        }
        var configuration = new MybatisConfiguration(
                new Environment("video-jobs", new JdbcTransactionFactory(), dataSource));
        configuration.addMapper(JobMapper.class);
        sessions = new MybatisSqlSessionFactoryBuilder().build(configuration);
    }

    boolean enabled() { return sessions != null; }

    void schedule(String id) { access(mapper -> mapper.schedule(id)); }

    void begin(String id) { access(mapper -> mapper.begin(id)); }

    void finish(String id, String stage) { access(mapper -> mapper.finish(id, stage)); }

    String stage(String id) { return enabled() ? access(mapper -> mapper.stage(id)) : null; }

    private <T> T access(Function<JobMapper, T> operation) {
        try (var session = sessions.openSession(true)) {
            return operation.apply(session.getMapper(JobMapper.class));
        }
    }

    @PreDestroy
    void close() { if (dataSource != null) dataSource.forceCloseAll(); }

    interface JobMapper {
        @Insert("""
                INSERT INTO video_job (video_id, stage) VALUES (#{id}, 'queued')
                ON DUPLICATE KEY UPDATE stage = IF(stage = 'failed', 'queued', stage)
                """)
        int schedule(@Param("id") String id);

        @Update("UPDATE video_job SET stage = 'running', attempts = attempts + 1 WHERE video_id = #{id}")
        int begin(@Param("id") String id);

        @Update("UPDATE video_job SET stage = #{stage} WHERE video_id = #{id}")
        int finish(@Param("id") String id, @Param("stage") String stage);

        @Select("SELECT stage FROM video_job WHERE video_id = #{id}")
        String stage(@Param("id") String id);
    }
}
