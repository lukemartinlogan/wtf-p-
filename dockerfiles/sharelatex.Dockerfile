FROM sharelatex/sharelatex:latest

# Install cursor-agent globally via npm
RUN npm install -g cursor-agent

# Install Inkscape for SVG support in LaTeX
RUN apt-get update && apt-get install -y inkscape && rm -rf /var/lib/apt/lists/*

# Configure tlmgr to use TeX Live 2025 archive repository
RUN tlmgr option repository https://ftp.math.utah.edu/pub/tex/historic/systems/texlive/2025/tlnet-final

# Install comprehensive LaTeX package collections
RUN tlmgr install \
    collection-latexextra \
    collection-mathscience \
    collection-pictures \
    collection-fontsrecommended \
    collection-bibtexextra

# Update font maps and format files
RUN mktexlsr && \
    updmap-sys
