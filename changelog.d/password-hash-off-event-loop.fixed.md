Password hashing runs on the thread pool instead of blocking the server, and wrong passwords sent over HTTP Basic are limited per client address (429) instead of costing a hash each, unthrottled.
