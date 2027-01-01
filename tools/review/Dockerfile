# Build from the repository root. Neither layer gets a provider credential.
FROM node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202 AS pose
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts --no-audit --no-fund
COPY src/ src/
COPY tools/aster/reference.ts tools/aster/skeleton.ts tools/aster/
COPY public/aster.vrm /pose/aster.glb
RUN node_modules/.bin/esbuild tools/aster/reference.ts --bundle --platform=node --format=cjs --outfile=/tmp/reference.cjs \
 && node /tmp/reference.cjs /pose

FROM python:3.11-slim-bookworm@sha256:239247b4474bd06f64928957080b8b3f0e6b889288c1d1c9cbe77ad489628254
ENV OPENBLAS_NUM_THREADS=1 OMP_NUM_THREADS=1 PYTHONDONTWRITEBYTECODE=1 HOME=/tmp
WORKDIR /app
COPY tools/aster/requirements.txt ./
RUN sed '/^python-fcl/d; /^Cython/d' requirements.txt > fit.txt \
 && python -m pip install --disable-pip-version-check --no-cache-dir --only-binary=:all: -r fit.txt
COPY --from=pose /pose/ /pose/
COPY tools/aster_fit.py tools/
COPY tools/aster/__init__.py tools/aster/fit.py tools/aster/geometry.py tools/aster/audit.py tools/aster/provenance.py tools/aster/
COPY tools/review/worker.py tools/review/bridge.py tools/review/
USER 65532:65532
ENTRYPOINT ["python", "-m", "tools.review.worker"]
