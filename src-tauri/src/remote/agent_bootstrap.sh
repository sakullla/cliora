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
IFS=' ' read -r cmd arg1 arg2 || exit 0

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
        [ "$(digest_file "$temporary")" = "$arg1" ] || fail agent_digest_mismatch "uploaded digest mismatch"
        chmod 700 "$temporary" 2>/dev/null || fail agent_remote_permission "cannot chmod agent"
        mv -f "$temporary" "$agent" 2>/dev/null || fail agent_remote_permission "cannot replace agent"
        trap - 0
        printf 'CLIORA_AGENT_READY\n'
        exec "$agent" --stdio
        ;;
    ABORT|'')
        exit 0
        ;;
    *)
        fail agent_bootstrap_failed "unknown command"
        ;;
esac
