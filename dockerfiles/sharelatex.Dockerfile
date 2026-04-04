FROM sharelatex/sharelatex:latest

# Install cursor-agent globally via npm
RUN npm install -g cursor-agent

# Install Inkscape for SVG support in LaTeX, plus Python 3 and pip
RUN apt-get update && apt-get install -y inkscape python3 python3-pip && rm -rf /var/lib/apt/lists/*

# Enable shell-escape for LaTeX to allow external command execution (needed for svg package with Inkscape)
RUN sed -i "s/'-interaction=batchmode',/'-interaction=batchmode',\\n    '-shell-escape',/" /overleaf/services/clsi/app/js/LatexRunner.js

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
