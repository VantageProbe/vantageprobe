Retention cleanup runs each step on its own, so one failing table no longer skips the rest, and the big tables (jobs, alert events, audit log) are deleted in slices of 10,000 rows.
