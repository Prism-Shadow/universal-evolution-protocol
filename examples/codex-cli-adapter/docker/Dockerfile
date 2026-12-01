FROM node:24-bookworm-slim@sha256:873f586f3794f52281bd039bf02c048a0be08fde619338f9941bad1eb6b34530
ARG CODEX_VERSION=0.144.1
RUN npm install --global --ignore-scripts --no-audit --no-fund "@openai/codex@${CODEX_VERSION}" && codex --version && npm cache clean --force
RUN apt-get update && apt-get install -y --no-install-recommends \
      python3-pandas python3-openpyxl python3-xlrd python3-xlsxwriter python3-matplotlib \
    && python3 -c 'import pandas, openpyxl, xlrd, xlsxwriter, matplotlib' \
    && rm -rf /var/lib/apt/lists/*
# Debian's xlrd 1.2 cannot load .xls via pandas 1.5. Use the compatible wheel.
ADD --checksum=sha256:ea762c3d29f4cca48d82df517b6d89fbce4db3107f9d78713e48cd321d5c9aa9 https://files.pythonhosted.org/packages/1a/62/c8d562e7766786ba6587d09c5a8ba9f718ed3fa8af7f4553e8f91c36f302/xlrd-2.0.2-py2.py3-none-any.whl /tmp/xlrd.whl
RUN python3 -m zipfile -e /tmp/xlrd.whl /usr/local/lib/python3.11/dist-packages && rm /tmp/xlrd.whl \
    && python3 -c 'from pandas.compat._optional import import_optional_dependency; assert import_optional_dependency("xlrd").__version__ == "2.0.2"'
ENV MPLBACKEND=Agg
COPY relay.mjs check-tools.mjs /opt/rsi/
ENTRYPOINT ["/usr/local/bin/node", "/opt/rsi/relay.mjs"]
