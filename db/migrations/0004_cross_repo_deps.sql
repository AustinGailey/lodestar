-- 0004: a dependency may name an item in another project (decision 0021).
--
-- `depends_on` in an opportunity file now accepts `project/OPP-NNNN` beside `OPP-NNNN`. Such an
-- item has no row here, so the foreign key from opportunity_deps.depends_on to opportunities (id)
-- has to go. The column stays, and a CHECK holds it to the two forms. `lodestar db import` still
-- refuses a dependency on an unknown item of this repo: it validates every file with the rules of
-- `lodestar validate` before it writes anything. opportunity_deps_no_self is untouched.

ALTER TABLE opportunity_deps DROP CONSTRAINT opportunity_deps_depends_on_fkey;

ALTER TABLE opportunity_deps ADD CONSTRAINT opportunity_deps_depends_on_check
  CHECK (depends_on ~ '^([a-z0-9][a-z0-9-]{0,39}/)?OPP-[0-9]{4}$');
