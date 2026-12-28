-- Old key rows were indexed by a digest. Resolve each binding before replacing
-- that index. The sealed values stay intact for the gateway's legacy reader.
ALTER TABLE public.ac_paused_sandboxes RENAME COLUMN account TO business_id;
ALTER TABLE public.ac_paused_sandboxes RENAME COLUMN sandbox_id TO old_instance;
ALTER TABLE public.ac_paused_sandboxes ADD COLUMN cube_sandbox_id text;

UPDATE public.ac_paused_sandboxes p SET cube_sandbox_id=k.cube_sandbox_id
FROM public.ac_sandbox_keys k
WHERE p.old_instance=k.sandbox_id AND k.revoked_ms IS NULL
  AND k.provider='cubesandbox'
  AND (k.account=p.business_id OR EXISTS (
      SELECT 1 FROM public.sandboxes s
      WHERE s.sandbox_id=p.business_id AND s.owner_sub=k.account
  ));

-- Never guess which VM to resume. Missing credentials, duplicate VMs, or
-- contradictory assignments abort the deployment transaction.
ALTER TABLE public.ac_paused_sandboxes ALTER COLUMN cube_sandbox_id SET NOT NULL;
ALTER TABLE public.ac_paused_sandboxes ADD UNIQUE (cube_sandbox_id);
DO $check$
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.ac_sandbox_keys
    WHERE provider='cubesandbox' AND revoked_ms IS NULL
      AND (cube_sandbox_id IS NULL OR sandbox_id<>left(encode(sha256(convert_to(cube_sandbox_id,'UTF8')),'hex'),12))
  ) THEN
    RAISE EXCEPTION 'Inconsistent legacy CubeSandbox credential';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.ac_paused_sandboxes p JOIN public.sandboxes s
    ON (s.sandbox_id=p.business_id AND s.cube_sandbox_id IS NOT NULL AND s.cube_sandbox_id<>p.cube_sandbox_id)
       OR (s.cube_sandbox_id=p.cube_sandbox_id AND s.sandbox_id<>p.business_id)
  ) THEN
    RAISE EXCEPTION 'Conflicting sandbox resume binding';
  END IF;
  IF EXISTS (
    SELECT 1 FROM public.sandbox_runs WHERE sandbox_id IS NOT NULL AND cube_sandbox_id IS NOT NULL
    GROUP BY cube_sandbox_id HAVING count(DISTINCT sandbox_id)>1
  ) THEN
    RAISE EXCEPTION 'Ambiguous historical sandbox binding';
  END IF;
END
$check$;

INSERT INTO public.ac_migration_archive(source,record_key,payload)
SELECT 'revoked-key', sandbox_id, (to_jsonb(k) - 'envd_token')::text
FROM public.ac_sandbox_keys k WHERE cube_sandbox_id IS NULL AND revoked_ms IS NOT NULL;
DELETE FROM public.ac_sandbox_keys WHERE cube_sandbox_id IS NULL AND revoked_ms IS NOT NULL;
ALTER TABLE public.ac_sandbox_keys DROP CONSTRAINT ac_sandbox_keys_pkey;
ALTER TABLE public.ac_sandbox_keys ADD PRIMARY KEY (cube_sandbox_id);
WITH prior AS (
  SELECT cube_sandbox_id,principal_id,min(sandbox_id) AS sandbox_id
  FROM public.sandbox_runs WHERE cube_sandbox_id IS NOT NULL AND sandbox_id IS NOT NULL
  GROUP BY cube_sandbox_id,principal_id
)
UPDATE public.ac_sandbox_keys k SET sandbox_id=COALESCE(
  (SELECT p.business_id FROM public.ac_paused_sandboxes p WHERE p.cube_sandbox_id=k.cube_sandbox_id),
  (SELECT s.sandbox_id FROM public.sandboxes s WHERE s.cube_sandbox_id=k.cube_sandbox_id),
  (SELECT r.sandbox_id FROM prior r WHERE r.cube_sandbox_id=k.cube_sandbox_id AND r.principal_id=k.account),
  k.account
);
ALTER TABLE public.ac_paused_sandboxes DROP COLUMN old_instance;
ALTER TABLE public.ac_paused_sandboxes RENAME COLUMN business_id TO sandbox_id;
-- A single-sandbox deployment can have a binding before its first archive.
INSERT INTO public.sandboxes(sandbox_id, owner_sub, name)
SELECT p.sandbox_id, k.account, k.account
FROM public.ac_paused_sandboxes p JOIN public.ac_sandbox_keys k USING(cube_sandbox_id)
WHERE p.sandbox_id=k.account ON CONFLICT (sandbox_id) DO NOTHING;
UPDATE public.sandboxes s SET cube_sandbox_id=p.cube_sandbox_id,
  sandbox_state=CASE WHEN p.revision=0 THEN 'running' ELSE 'paused' END
FROM public.ac_paused_sandboxes p WHERE p.sandbox_id=s.sandbox_id AND s.cube_sandbox_id IS NULL;
