#!/usr/bin/env bash
# Extract translatable strings and compile the catalogues.
#
#   dev/i18n.sh extract    refresh po/phone-bench.pot and merge it into every po/*.po
#   dev/i18n.sh compile [dir]
#                          build <dir>/locale/<lang>/LC_MESSAGES/phone-bench.mo (default: dist;
#                          the app builds it next to its own bundle)
#
# Sources live in src and in the core, host and app packages, which raise most messages.
set -euo pipefail

cd "$(dirname "$0")/.."
DOMAIN='phone-bench'
POT="po/$DOMAIN.pot"

case "${1:-}" in
extract)
    # Paths are relative to packages/cli, so the #: references stay stable for every checkout.
    find src ../core/src ../host/src ../app/src -type f -name '*.ts' ! -name '*.spec.ts' | LC_ALL=C sort > po/POTFILES.in
    xgettext \
        --files-from=po/POTFILES.in \
        --output="$POT" \
        --from-code=UTF-8 \
        --language=JavaScript \
        --keyword=_ \
        --keyword=_n:1,2 \
        --add-comments=TRANSLATORS \
        --package-name="$DOMAIN" \
        --msgid-bugs-address='https://github.com/JumpLink/phone-bench/issues'
    while read -r lang; do
        [ -n "$lang" ] || continue
        if [ -f "po/$lang.po" ]; then
            msgmerge --update --previous --backup=none "po/$lang.po" "$POT"
        else
            msginit --no-translator --locale="$lang" --input="$POT" --output-file="po/$lang.po"
        fi
    done < po/LINGUAS
    printf 'extracted %s msgids\n' "$(grep -c '^msgid "' "$POT")"
    ;;
compile)
    while read -r lang; do
        [ -n "$lang" ] || continue
        out="${2:-dist}/locale/$lang/LC_MESSAGES"
        mkdir -p "$out"
        # `--check` refuses a msgstr whose format specifiers differ from its msgid.
        msgfmt --check --output-file="$out/$DOMAIN.mo" "po/$lang.po"
        printf 'compiled %-6s -> %s\n' "$lang" "$out/$DOMAIN.mo"
    done < po/LINGUAS
    ;;
*)
    printf 'usage: %s <extract|compile [dir]>\n' "$0" >&2
    exit 2
    ;;
esac
