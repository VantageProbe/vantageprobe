Status page subscription confirmation links are built from `PUBLIC_URL` only, never from the request's Host header. With `PUBLIC_URL` empty, email subscription is switched off and the form says so.
