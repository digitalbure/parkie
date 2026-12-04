#!/usr/bin/env bash
# One-shot developer setup for macOS (Apple Silicon or Intel).
# Safe to re-run: anything already installed is skipped.
set -euo pipefail

say() { printf "\n\033[1m==> %s\033[0m\n" "$1"; }

# 1. Homebrew
if ! command -v brew >/dev/null 2>&1; then
  say "Installing Homebrew"
  /bin/bash -c "$(curl -fsSL https://raw.githubusercontent.com/Homebrew/install/HEAD/install.sh)"
  eval "$(/opt/homebrew/bin/brew shellenv 2>/dev/null || /usr/local/bin/brew shellenv)"
fi
brew update

# 2. Command-line tools
say "Installing command-line tools"
for f in git node@22 openjdk@21 gh hashicorp/tap/terraform; do
  brew list --formula "${f##*/}" >/dev/null 2>&1 || brew install "$f"
done

# 3. Apps
say "Installing apps"
for c in google-cloud-sdk flutter visual-studio-code android-studio; do
  brew list --cask "$c" >/dev/null 2>&1 || brew install --cask "$c"
done

# 4. PATH for keg-only Node 22 and Java 21
PREFIX="$(brew --prefix)"
PROFILE="$HOME/.zprofile"
add_path() { grep -qsF "$1" "$PROFILE" || echo "$1" >> "$PROFILE"; }
add_path "export PATH=\"$PREFIX/opt/node@22/bin:\$PATH\""
add_path "export PATH=\"$PREFIX/opt/openjdk@21/bin:\$PATH\""
add_path "export JAVA_HOME=\"$PREFIX/opt/openjdk@21/libexec/openjdk.jdk/Contents/Home\""
export PATH="$PREFIX/opt/node@22/bin:$PREFIX/opt/openjdk@21/bin:$PATH"

# 5. Firebase CLI
say "Installing Firebase CLI"
command -v firebase >/dev/null 2>&1 || npm install -g firebase-tools

# 6. Claude Code
say "Installing Claude Code"
command -v claude >/dev/null 2>&1 || curl -fsSL https://claude.ai/install.sh | bash

# 7. Flutter / Android
say "Flutter checks"
flutter config --no-analytics >/dev/null || true
echo "Open Android Studio once to finish the SDK setup, then run:"
echo "  flutter doctor --android-licenses && flutter doctor"

say "Done. Open a new terminal, then run ./scripts/check-prereqs.sh"
