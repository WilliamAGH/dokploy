# Dockerfile for DevContainer
FROM node:24.22.1-bookworm-slim

# Install essential packages
RUN apt-get update && apt-get install -y \
    curl \
    bash \
    git \
    && apt-get clean \
    && rm -rf /var/lib/apt/lists/*

# Set up PNPM
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME/bin:$PATH"
RUN corepack enable && corepack prepare pnpm@12.3.4 --activate && pnpm --version

# Create workspace directory
WORKDIR /workspaces/dokploy

# Set up user permissions
USER node
