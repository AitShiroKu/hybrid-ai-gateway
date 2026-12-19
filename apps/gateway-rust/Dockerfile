FROM rust:1.96-slim AS builder
WORKDIR /app
COPY Cargo.toml ./
COPY apps/gateway-rust ./apps/gateway-rust
RUN cargo build --release -p gateway-rust

FROM debian:bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
COPY --from=builder /app/target/release/gateway-rust /usr/local/bin/gateway-rust
EXPOSE 8080
CMD ["gateway-rust"]
