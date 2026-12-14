The agent's built-in responder, when told to pick its own port, no longer fails to start now and then because the TCP side of the port it picked was already in use: it tries another.
