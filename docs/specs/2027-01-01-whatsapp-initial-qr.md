# First QR after reconnect

## Scope

Medium UI change on top of 30ffe36. An owner returning to the WhatsApp setup screen can reach a scanner without a scannable image. An ordinary status request reads the stored QR. Repeating that request every two seconds cannot request a new code. The previous scanner waited for the full 45-second expiry before asking for a new one.

## Plan and acceptance

1. Test the scanner with a controlled clock and fake bridge responses. Never use a real pairing code in tests, screenshots or logs.
2. When a live scanner gets a connecting or closed response with no QR, request one early renewal within ten seconds through the existing refresh path. Keep the ordinary poll interval, existing backoff for a busy provider and manual controls. Do not loop on empty results.
3. Show the scan instruction only when the code is available. Preserve the full expiry cycle once a valid code exists. A terminal response, unmount, account change or session change must supersede the old attempt.
4. Run scanner, setup and session guard regressions and the application typecheck. Check the Arabic waiting state and expiry in the existing translation namespace.

This change concerns the scanner after reconnect returns. It does not shorten the server operation lock, create a second account, alter token storage, or change database or provider contracts. Revert the UI commit if early refresh causes regressions.
