-- Preserve raw pages for reads. The bounded v7 rebuild populates overrides
-- for snapshot pages. Until then the existing FTS tokens still match the view.
ALTER TABLE brain_pages ADD COLUMN search_content TEXT;
UPDATE brain_index_meta SET rebuild_cursor = NULL WHERE rebuild_cursor IS NOT NULL;

DROP TRIGGER brain_pages_fts_before_insert;
DROP TRIGGER brain_pages_fts_after_insert;
DROP TRIGGER brain_pages_fts_after_delete;
DROP TRIGGER brain_pages_fts_after_update;
DROP VIEW brain_pages_fts_source;

CREATE VIEW brain_pages_fts_source AS
SELECT id,
       replace(replace(replace(path, '/', ' '), '-', ' '), '_', ' ') AS path_text,
       coalesce(title, '') AS title,
       coalesce(search_content, content) AS content
FROM brain_pages;

-- An external-content table forgets a row only when handed the values it indexed.
-- INSERT OR REPLACE removes the row it replaces without firing a DELETE trigger, so that
-- row is forgotten before the insert, while its old values can still be read.
CREATE TRIGGER brain_pages_fts_before_insert BEFORE INSERT ON brain_pages BEGIN
  INSERT INTO brain_pages_fts (brain_pages_fts, rowid, path_text, title, content)
  SELECT 'delete', id, replace(replace(replace(path, '/', ' '), '-', ' '), '_', ' '),
         coalesce(title, ''), coalesce(search_content, content)
  FROM brain_pages WHERE brain_id = new.brain_id AND path = new.path;
END;

CREATE TRIGGER brain_pages_fts_after_insert AFTER INSERT ON brain_pages BEGIN
  INSERT INTO brain_pages_fts (rowid, path_text, title, content)
  VALUES (new.id, replace(replace(replace(new.path, '/', ' '), '-', ' '), '_', ' '),
          coalesce(new.title, ''), coalesce(new.search_content, new.content));
END;

CREATE TRIGGER brain_pages_fts_after_delete AFTER DELETE ON brain_pages BEGIN
  INSERT INTO brain_pages_fts (brain_pages_fts, rowid, path_text, title, content)
  VALUES ('delete', old.id, replace(replace(replace(old.path, '/', ' '), '-', ' '), '_', ' '),
          coalesce(old.title, ''), coalesce(old.search_content, old.content));
END;

CREATE TRIGGER brain_pages_fts_after_update AFTER UPDATE ON brain_pages BEGIN
  INSERT INTO brain_pages_fts (brain_pages_fts, rowid, path_text, title, content)
  VALUES ('delete', old.id, replace(replace(replace(old.path, '/', ' '), '-', ' '), '_', ' '),
          coalesce(old.title, ''), coalesce(old.search_content, old.content));
  INSERT INTO brain_pages_fts (rowid, path_text, title, content)
  VALUES (new.id, replace(replace(replace(new.path, '/', ' '), '-', ' '), '_', ' '),
          coalesce(new.title, ''), coalesce(new.search_content, new.content));
END;
