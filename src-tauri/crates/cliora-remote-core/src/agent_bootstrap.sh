set -eu
export LC_ALL=C

fail() {
    code="$1"
    shift
    printf 'CLIORA_AGENT_ERR %s %s\n' "$code" "$*" >&2
    exit 2
}

sys=$(uname -s 2>/dev/null || printf unknown)
case "$sys" in
    MINGW*|MSYS*|CYGWIN*)
        printf 'CLIORA_AGENT_SWITCH_WINDOWS\n'
        exit 0
        ;;
esac
arch=$(uname -m 2>/dev/null || printf unknown)
uid=$(id -u)

check_private() {
    [ ! -L "$1" ] || fail agent_remote_permission "symlink not allowed: $1"
    metadata=$(ls -ldn "$1" 2>/dev/null) || fail agent_remote_permission "stat failed: $1"
    mode=$(printf '%s' "$metadata" | cut -c1-10)
    owner=$(printf '%s' "$metadata" | awk '{print $3}')
    [ "$owner" = "$uid" ] || fail agent_remote_permission "owner mismatch: $1"
    case "$mode" in
        ?????w*|????????w*) fail agent_remote_permission "group/other writable: $1" ;;
    esac
}

ensure_dir() {
    create="$1"
    dir="$HOME"
    for part in .cliora agent; do
        dir="$dir/$part"
        if [ ! -e "$dir" ] && [ ! -L "$dir" ]; then
            if [ "$create" = "1" ]; then
                (umask 077; mkdir "$dir") 2>/dev/null || fail agent_remote_permission "cannot create $dir"
            else
                return 1
            fi
        fi
        [ -d "$dir" ] || fail agent_remote_permission "not a directory: $dir"
        check_private "$dir"
    done
    return 0
}

digest_file() {
    if command -v sha256sum >/dev/null 2>&1; then
        sha256sum "$1" | cut -d ' ' -f1
    elif command -v shasum >/dev/null 2>&1; then
        shasum -a 256 "$1" | cut -d ' ' -f1
    else
        fail agent_bootstrap_failed "missing sha256 tool"
    fi
}

activate_staged_agent() {
    [ "$(digest_file "$temporary")" = "$arg1" ] || fail agent_digest_mismatch "uploaded digest mismatch"
    chmod 700 "$temporary" 2>/dev/null || fail agent_remote_permission "cannot chmod agent"
    mv -f "$temporary" "$agent" 2>/dev/null || fail agent_remote_permission "cannot replace agent"
    printf 'CLIORA_AGENT_READY\n'
    exec "$agent" --stdio
}

directory="$HOME/.cliora/agent"
agent="$directory/cliora-remote-agent"
installed=none

if ensure_dir 0; then
    if [ -e "$agent" ] || [ -L "$agent" ]; then
        [ ! -L "$agent" ] && [ -f "$agent" ] || fail agent_remote_permission "unsafe agent file"
        check_private "$agent"
        installed=$(digest_file "$agent")
    fi
fi

if [ -n "${expected:-}" ] && [ "$installed" = "$expected" ]; then
    chmod 700 "$agent" 2>/dev/null || true
    printf 'CLIORA_AGENT_READY\n'
    exec "$agent" --stdio
fi

printf 'CLIORA_AGENT_NEED system=%s arch=%s installed=%s\n' "$sys" "$arch" "$installed"
IFS=' ' read -r cmd arg1 arg2 arg3 || exit 0

# The desktop has already verified the release signature and supplies the exact
# binary digest. Downloading on the host avoids shipping the binary over a
# fragile SSH route. The validated client upload remains available.
if [ "$cmd" = FETCH ]; then
    case "${arg2:-}" in ''|*[!0-9]*) fail agent_bootstrap_failed "invalid payload size" ;; esac
    case "${arg3:-}" in
        https://github.com/sakullla/cliora/releases/download/v*/cliora-remote-agent_*.tar.gz) ;;
        *) fail agent_bootstrap_failed "invalid release archive URL" ;;
    esac
    if command -v curl >/dev/null 2>&1 && command -v tar >/dev/null 2>&1; then
        ensure_dir 1 || fail agent_remote_permission "cannot prepare agent directory"
        umask 077
        archive=$(mktemp "$directory/.archive.XXXXXXXX") || fail agent_remote_permission "cannot create archive file"
        temporary=
        trap 'rm -f "$archive"; [ -z "$temporary" ] || rm -f "$temporary"' 0
        temporary=$(mktemp "$directory/.incoming.XXXXXXXX") || fail agent_remote_permission "cannot create temp file"
        if curl -q --fail --silent --location --proto '=https' --proto-redir '=https' \
            --connect-timeout 5 --max-time 12 --max-filesize 67108864 --output "$archive" -- "$arg3" \
            && tar -xOzf "$archive" cliora-remote-agent 2>/dev/null | head -c "$arg2" > "$temporary" \
            && [ "$(digest_file "$temporary")" = "$arg1" ]; then
            rm -f "$archive"
            activate_staged_agent
        fi
        rm -f "$archive" "$temporary"
        trap - 0
    fi
    printf 'CLIORA_AGENT_UPLOAD\n'
    IFS=' ' read -r cmd arg1 arg2 arg3 || exit 0
fi

case "$cmd" in
    EXEC)
        ensure_dir 0 || fail agent_bootstrap_failed "agent directory missing"
        [ -n "${arg1:-}" ] && [ -f "$agent" ] && [ ! -L "$agent" ] || fail agent_bootstrap_failed "agent missing"
        check_private "$agent"
        [ "$(digest_file "$agent")" = "$arg1" ] || fail agent_digest_mismatch "installed digest mismatch"
        chmod 700 "$agent" 2>/dev/null || true
        printf 'CLIORA_AGENT_READY\n'
        exec "$agent" --stdio
        ;;
    INSTALL)
        [ -n "${arg1:-}" ] && [ -n "${arg2:-}" ] || fail agent_bootstrap_failed "missing install arguments"
        case "$arg2" in
            ''|*[!0-9]*) fail agent_bootstrap_failed "invalid payload size" ;;
        esac
        ensure_dir 1 || fail agent_remote_permission "cannot prepare agent directory"
        umask 077
        temporary=$(mktemp "$directory/.incoming.XXXXXXXX" 2>/dev/null) || fail agent_remote_permission "cannot create temp file"
        trap 'rm -f "$temporary"' 0
        head -c "$arg2" > "$temporary" || fail agent_bootstrap_failed "upload stream failed"
        activate_staged_agent
        ;;
    ABORT|'')
        exit 0
        ;;
    *)
        fail agent_bootstrap_failed "unknown command"
        ;;
esac
