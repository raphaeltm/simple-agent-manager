-- External projects get their internal repo at creation or next workspace startup.
-- SAM-only projects keep the primary URL in repository and need no backfill.
ALTER TABLE projects ADD COLUMN internal_git_url TEXT;
