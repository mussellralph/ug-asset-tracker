FROM python:3.12-slim-bookworm
RUN apt-get update \
    && apt-get install -y --no-install-recommends postgresql-client ca-certificates tzdata \
    && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/ug-digest
COPY requirements-mcp.txt .
RUN pip install --no-cache-dir -r requirements-mcp.txt
COPY mcp_server.py report.py ./
USER 65532:65532
EXPOSE 8765
CMD ["python", "mcp_server.py"]
