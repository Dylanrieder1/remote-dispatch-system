FROM mwader/static-ffmpeg:7.1 AS ffmpeg

FROM python:3.11-slim
COPY --from=ffmpeg /ffmpeg /usr/local/bin/ffmpeg
WORKDIR /app
ENV PIP_NO_CACHE_DIR=1 PYTHONUNBUFFERED=1
COPY requirements.txt .
RUN pip install -i https://pypi.tuna.tsinghua.edu.cn/simple -r requirements.txt
COPY worker.py .
CMD ["python", "worker.py"]
