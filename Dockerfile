FROM python:3.12-slim

WORKDIR /app
COPY server.py ./
COPY web ./web

ENV WULING_HOST=0.0.0.0
ENV PORT=8855
EXPOSE 8855

CMD ["python", "server.py"]
