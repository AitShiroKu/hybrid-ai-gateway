import { REDIS_CONSUMER_GROUPS, REDIS_STREAMS } from "@gateway/shared-types";

export const workerConfig = {
  stream: REDIS_STREAMS.USAGE_EVENTS,
  consumerGroup: REDIS_CONSUMER_GROUPS.BILLING_WORKERS,
};

if (import.meta.main) {
  console.log(
    `workers stub ready (stream=${workerConfig.stream}, group=${workerConfig.consumerGroup})`,
  );
}
