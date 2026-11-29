#!/usr/bin/env bash
set -euo pipefail
umask 077

name=supabase_auth_sereness-match-phase2
network=supabase_network_sereness-match-phase2
mode="${1:-fixed}"
[[ "$mode" == fixed || "$mode" == generated ]]
[[ "${SMS_TEST_NUMBER:-}" =~ ^\+81[0-9]{10}$ && "${SMS_TEST_OTHER:-}" =~ ^\+81[0-9]{10}$ &&
   "${SMS_TEST_CODE:-}" =~ ^[0-9]{6}$ ]]
temp="$(mktemp -d)"
trap 'rm -f "$temp/inspect" "$temp/env" "$temp/labels"; rmdir "$temp"' EXIT
docker inspect "$name" > "$temp/inspect"
image="$(jq -er '.[0].Config.Image' "$temp/inspect")"
jq -e --arg network "$network" '.[0].NetworkSettings.Networks | has($network)' "$temp/inspect" >/dev/null
[[ "$image" == *'/gotrue:v2.'* ]]
# The pinned CLI disables phone login without a sender. Explicitly enable only
# the isolated Auth container. No provider or external delivery hook is allowed.
jq -e '.[0].Config.Env | all(test("^GOTRUE_SMS_PROVIDER=.+|^GOTRUE_HOOK_SEND_SMS_ENABLED=true$") | not)'   "$temp/inspect" >/dev/null
jq -r '.[0].Config.Env[] | select(test("^GOTRUE_(EXTERNAL_PHONE_ENABLED|RATE_LIMIT_HEADER|SMS_(TEST_OTP|AUTOCONFIRM|MAX_FREQUENCY|OTP_EXP|OTP_LENGTH)|HOOK_SEND_SMS_(ENABLED|URI))=") | not)' "$temp/inspect" > "$temp/env"
printf '%s\n' GOTRUE_EXTERNAL_PHONE_ENABLED=true GOTRUE_SMS_AUTOCONFIRM=false GOTRUE_SMS_MAX_FREQUENCY=60s GOTRUE_SMS_OTP_EXP=300 GOTRUE_SMS_OTP_LENGTH=6 >> "$temp/env"
if [[ "$mode" == fixed ]]; then
  printf '%s\n' "GOTRUE_SMS_TEST_OTP=${SMS_TEST_NUMBER#+}:$SMS_TEST_CODE,${SMS_TEST_OTHER#+}:$SMS_TEST_CODE" >> "$temp/env"
else
  printf '%s\n' GOTRUE_SMS_TEST_OTP= GOTRUE_HOOK_SEND_SMS_ENABLED=true GOTRUE_RATE_LIMIT_HEADER=X-Forwarded-For \
    GOTRUE_HOOK_SEND_SMS_URI=pg-functions://postgres/sms_delivery_fixture/capture >> "$temp/env"
fi
jq -r '.[0].Config.Labels // {} | to_entries[] | "\(.key)=\(.value)"' "$temp/inspect" > "$temp/labels"
docker rm -f "$name" >/dev/null
docker run -d --name "$name" --network "$network" --network-alias auth --env-file "$temp/env" --label-file "$temp/labels" "$image" >/dev/null
key="$(supabase status -o json | jq -er '.PUBLISHABLE_KEY')"
for _ in {1..30}; do
  if curl -fsS -H "apikey: $key" http://127.0.0.1:54321/auth/v1/settings 2>/dev/null |
    jq -e '.external.phone == true' >/dev/null; then exit 0; fi
  sleep 1
done
echo 'Disposable phone Auth did not become ready' >&2
exit 1
