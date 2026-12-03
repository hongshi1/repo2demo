package io.github.hongshi1.repo2demo;

import jakarta.annotation.PreDestroy;
import org.apache.rocketmq.client.consumer.DefaultMQPushConsumer;
import org.apache.rocketmq.client.consumer.listener.ConsumeConcurrentlyStatus;
import org.apache.rocketmq.client.consumer.listener.MessageListenerConcurrently;
import org.apache.rocketmq.client.producer.DefaultMQProducer;
import org.apache.rocketmq.client.producer.SendStatus;
import org.apache.rocketmq.common.consumer.ConsumeFromWhere;
import org.apache.rocketmq.common.message.Message;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.stereotype.Component;

import java.nio.charset.StandardCharsets;
import java.util.Set;
import java.util.function.Predicate;

@Component
final class VideoBroker {
    private static final String TOPIC = "REPO2DEMO_VIDEO_INDEX";
    private static final String GROUP = "Repo2DemoVideoIndex";
    private final String server;
    private final String role;
    private DefaultMQProducer producer;
    private DefaultMQPushConsumer consumer;

    VideoBroker(@Value("${REPO2DEMO_ROCKETMQ_NAMESRV:}") String server,
                @Value("${REPO2DEMO_VIDEO_ROLE:both}") String role) {
        this.server = server;
        if (!Set.of("web", "worker", "both").contains(role)) {
            throw new IllegalArgumentException("Video role must be web, worker or both");
        }
        this.role = role;
    }

    boolean enabled() { return !server.isBlank(); }

    void start(Predicate<String> handler) throws Exception {
        if (!enabled()) return;
        if (!role.equals("worker")) {
            producer = new DefaultMQProducer(GROUP + "Producer");
            producer.setNamesrvAddr(server);
            producer.setVipChannelEnabled(false);
            producer.start();
        }
        if (!role.equals("web")) {
            consumer = new DefaultMQPushConsumer(GROUP + "Consumer");
            consumer.setNamesrvAddr(server);
            consumer.setVipChannelEnabled(false);
            consumer.setConsumeThreadMin(1);
            consumer.setConsumeThreadMax(1);
            consumer.setConsumeMessageBatchMaxSize(1);
            consumer.setConsumeFromWhere(ConsumeFromWhere.CONSUME_FROM_FIRST_OFFSET);
            consumer.setConsumeTimeout(40);
            consumer.setMaxReconsumeTimes(8);
            consumer.subscribe(TOPIC, "*");
            consumer.registerMessageListener((MessageListenerConcurrently) (messages, context) -> {
                String id = new String(messages.getFirst().getBody(), StandardCharsets.UTF_8);
                if (!id.matches("[a-f0-9]{64}")) return ConsumeConcurrentlyStatus.CONSUME_SUCCESS;
                try {
                    return handler.test(id) ? ConsumeConcurrentlyStatus.CONSUME_SUCCESS
                            : ConsumeConcurrentlyStatus.RECONSUME_LATER;
                } catch (RuntimeException failure) {
                    LoggerFactory.getLogger(VideoBroker.class).error("Video job {} will be redelivered", id, failure);
                    return ConsumeConcurrentlyStatus.RECONSUME_LATER;
                }
            });
            consumer.start();
        }
    }

    void publish(String id) throws Exception {
        if (producer == null) throw new IllegalStateException("This worker does not accept API submissions");
        var message = new Message(TOPIC, "index", id, id.getBytes(StandardCharsets.UTF_8));
        if (producer.send(message, 5000).getSendStatus() != SendStatus.SEND_OK) {
            throw new IllegalStateException("RocketMQ did not confirm the job");
        }
    }

    @PreDestroy
    void stop() {
        if (consumer != null) consumer.shutdown();
        if (producer != null) producer.shutdown();
    }
}
