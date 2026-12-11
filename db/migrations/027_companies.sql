-- The original restaurant stays in public; new companies get independent schemas.
CREATE SCHEMA tavomint_control;
CREATE TABLE tavomint_control.companies (
 id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
 name text NOT NULL CHECK(length(btrim(name)) BETWEEN 1 AND 120),
 slug text NOT NULL UNIQUE CHECK(slug ~ '^[a-z][a-z0-9-]{1,39}$'),
 schema_name text NOT NULL UNIQUE CHECK(schema_name='public' OR schema_name ~ '^company_[0-9a-f]{32}$'),
 is_default boolean NOT NULL DEFAULT false,
 active boolean NOT NULL DEFAULT true,
 created_by uuid REFERENCES public.users(id),
 created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX companies_one_default ON tavomint_control.companies(is_default) WHERE is_default;
INSERT INTO tavomint_control.companies(name,slug,schema_name,is_default)
VALUES(COALESCE((SELECT restaurant_name FROM public.settings LIMIT 1),'Tavomint'),'main','public',true);
CREATE TABLE tavomint_control.owner_memberships (
 owner_user_id uuid NOT NULL REFERENCES public.users(id),
 company_id uuid NOT NULL REFERENCES tavomint_control.companies(id),
 local_user_id uuid NOT NULL,
 PRIMARY KEY(owner_user_id,company_id),
 UNIQUE(company_id,local_user_id)
);
CREATE TABLE tavomint_control.public_tokens (
 kind text NOT NULL CHECK(kind IN ('guest','printer')),
 token_hash text NOT NULL,
 company_id uuid NOT NULL REFERENCES tavomint_control.companies(id),
 PRIMARY KEY(kind,token_hash)
);
CREATE FUNCTION tavomint_control.register_public_token() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE cid uuid; token_kind text;
BEGIN
 SELECT id INTO STRICT cid FROM tavomint_control.companies WHERE schema_name=TG_TABLE_SCHEMA;
 token_kind := CASE WHEN TG_TABLE_NAME='guest_links' THEN 'guest' ELSE 'printer' END;
 IF TG_OP='TRUNCATE' THEN
  DELETE FROM tavomint_control.public_tokens WHERE company_id=cid AND kind=token_kind;
  RETURN NULL;
 END IF;
 IF TG_OP IN ('DELETE','UPDATE') THEN
  DELETE FROM tavomint_control.public_tokens WHERE company_id=cid AND kind=token_kind AND token_hash=OLD.token_hash;
 END IF;
 IF TG_OP IN ('INSERT','UPDATE') THEN
  INSERT INTO tavomint_control.public_tokens(kind,token_hash,company_id) VALUES(token_kind,NEW.token_hash,cid);
  RETURN NEW;
 END IF;
 RETURN OLD;
END $$;
CREATE TRIGGER company_token_registry AFTER INSERT OR UPDATE OF token_hash OR DELETE ON public.guest_links FOR EACH ROW EXECUTE FUNCTION tavomint_control.register_public_token();
CREATE TRIGGER company_token_registry AFTER INSERT OR UPDATE OF token_hash OR DELETE ON public.print_agents FOR EACH ROW EXECUTE FUNCTION tavomint_control.register_public_token();
CREATE TRIGGER company_guest_registry_reset AFTER TRUNCATE ON public.guest_links FOR EACH STATEMENT EXECUTE FUNCTION tavomint_control.register_public_token();
INSERT INTO tavomint_control.public_tokens(kind,token_hash,company_id)
SELECT 'guest',token_hash,c.id FROM public.guest_links CROSS JOIN tavomint_control.companies c WHERE c.is_default
UNION ALL SELECT 'printer',token_hash,c.id FROM public.print_agents CROSS JOIN tavomint_control.companies c WHERE c.is_default;
