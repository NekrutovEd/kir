# docconv — преобразование офисных документов для агентов KIR.
#
# LibreOffice без окна за маленьким HTTP-сервером на стандартной библиотеке
# Python (без сторонних пакетов). Контейнер живёт только во внутренней сети
# Docker без выхода наружу, с файловой системой только для чтения; документы
# лежат в tmpfs ровно на время одного преобразования.
FROM debian:bookworm-slim

RUN apt-get update \
    && apt-get install -y --no-install-recommends \
        libreoffice-writer-nogui \
        python3 \
        fonts-liberation fonts-liberation2 \
        fonts-crosextra-carlito fonts-crosextra-caladea \
        fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/* /var/cache/apt/*

COPY server.py /opt/docconv/server.py
COPY profile/ /opt/docconv/profile/

USER 65534:65534
ENV HOME=/tmp LANG=C.UTF-8 PYTHONDONTWRITEBYTECODE=1
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --retries=3 \
    CMD ["python3", "-c", "import urllib.request; urllib.request.urlopen('http://127.0.0.1:8080/health', timeout=4)"]
CMD ["python3", "-I", "/opt/docconv/server.py"]
