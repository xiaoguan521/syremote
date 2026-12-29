set -eu
umask 077
label=system/com.xiaoguan521.syremote.tailscaled
fail() { echo "$1" >&2; exit 1; }

if ! /bin/launchctl print "$label" 2>/dev/null | /usr/bin/grep -q 'state = running'; then
    /bin/launchctl bootout "$label" 2>/dev/null || true
    dir=$(/usr/bin/mktemp -d /private/var/run/syremote.XXXXXXXX)
    file="$dir/com.xiaoguan521.syremote.tailscaled.plist"
    trap '/bin/rm -f "$file"; /bin/rmdir "$dir"' EXIT
    printf '%s' "$job" | /usr/bin/plutil -convert xml1 -o "$file" - || fail SY_LAUNCH
    /bin/chmod 600 "$file"
    /bin/launchctl bootstrap system "$file" || fail SY_LAUNCH
fi

# Never hand out operator rights until this daemon is actually responding.
i=0
while [ "$i" -lt 50 ]; do
    if [ -S "$sock" ] && "$cli" --socket="$sock" status --json >/dev/null 2>&1; then
        "$cli" --socket="$sock" set --operator="$operator" >/dev/null || fail SY_OPERATOR
        /usr/sbin/chown "$operator" "$sock" || fail SY_OPERATOR
        /bin/chmod 600 "$sock" || fail SY_OPERATOR
        exit 0
    fi
    i=$((i + 1))
    /bin/sleep 0.3
done
fail SY_SOCKET
