-- Status pages: a public view of chosen checks, for people outside the team.
CREATE TABLE status_pages (
    id          uuid        PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id      uuid        NOT NULL REFERENCES orgs (id) ON DELETE CASCADE,
    slug        text        NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,48}$'),   -- the public URL is /status/<slug>
    title       text        NOT NULL,
    description text        NOT NULL DEFAULT '',
    banner      text        NOT NULL DEFAULT '',        -- an announcement shown above the components
    published   boolean     NOT NULL DEFAULT false,     -- unpublished pages answer 404 to the public
    created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX status_pages_org ON status_pages (org_id);

CREATE TABLE status_page_components (
    page_id  uuid NOT NULL REFERENCES status_pages (id) ON DELETE CASCADE,
    check_id uuid NOT NULL REFERENCES checks (id) ON DELETE CASCADE,
    label    text NOT NULL,                             -- what the public sees; the check's name and target stay private
    position int  NOT NULL DEFAULT 0,
    PRIMARY KEY (page_id, check_id)
);
