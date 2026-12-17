The control plane now logs a warning at start when PUBLIC_URL is a plain http:// address that is not local, since passwords and agent tokens would cross the network unencrypted.
