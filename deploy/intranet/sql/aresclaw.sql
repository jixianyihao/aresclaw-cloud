--
-- PostgreSQL database dump
--

\restrict mPMP3iPlXbBBMHgKPVwtdorfTKjvENhh42MuiwU2HXtpP1EdtG55yJji7fvFXAN

-- Dumped from database version 15.20
-- Dumped by pg_dump version 15.20

SET statement_timeout = 0;
SET lock_timeout = 0;
SET idle_in_transaction_session_timeout = 0;
SET client_encoding = 'UTF8';
SET standard_conforming_strings = on;
SELECT pg_catalog.set_config('search_path', '', false);
SET check_function_bodies = false;
SET xmloption = content;
SET client_min_messages = warning;
SET row_security = off;

SET default_table_access_method = heap;

--
-- Name: ac_environments; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ac_environments (
    account text NOT NULL,
    holder text,
    expires_ms bigint DEFAULT 0 NOT NULL,
    next_ms bigint,
    retry_ms bigint DEFAULT 0 NOT NULL,
    revision bigint DEFAULT 0 NOT NULL
);


--
-- Name: ac_runs; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ac_runs (
    id text NOT NULL,
    owner text NOT NULL,
    ticket text NOT NULL,
    payload text NOT NULL,
    state text NOT NULL,
    schedule_id text,
    session_id text,
    output text,
    error text,
    worker text,
    created_ms bigint NOT NULL,
    updated_ms bigint NOT NULL
);


--
-- Name: ac_sandbox_keys; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ac_sandbox_keys (
    sandbox_id text NOT NULL,
    account text NOT NULL,
    provider text NOT NULL,
    cube_sandbox_id text,
    envd_token text NOT NULL,
    created_ms bigint NOT NULL,
    updated_ms bigint NOT NULL,
    revoked_ms bigint
);


--
-- Name: ac_schedules; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.ac_schedules (
    id text NOT NULL,
    owner text NOT NULL,
    ticket text NOT NULL,
    payload text NOT NULL,
    state text NOT NULL,
    next_ms bigint,
    created_ms bigint NOT NULL
);


--
-- Name: business_templates; Type: TABLE; Schema: public; Owner: -
--

CREATE TABLE public.business_templates (
    id text DEFAULT (gen_random_uuid())::text NOT NULL,
    name text NOT NULL,
    cube_template_id text NOT NULL,
    default_model text,
    config jsonb DEFAULT '{}'::jsonb NOT NULL,
    enabled boolean DEFAULT true NOT NULL,
    code text NOT NULL,
    visible boolean DEFAULT true NOT NULL
);


--
-- Name: ac_environments ac_environments_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ac_environments
    ADD CONSTRAINT ac_environments_pkey PRIMARY KEY (account);


--
-- Name: ac_runs ac_runs_owner_ticket_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ac_runs
    ADD CONSTRAINT ac_runs_owner_ticket_key UNIQUE (owner, ticket);


--
-- Name: ac_runs ac_runs_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ac_runs
    ADD CONSTRAINT ac_runs_pkey PRIMARY KEY (id);


--
-- Name: ac_sandbox_keys ac_sandbox_keys_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ac_sandbox_keys
    ADD CONSTRAINT ac_sandbox_keys_pkey PRIMARY KEY (sandbox_id);


--
-- Name: ac_schedules ac_schedules_owner_ticket_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ac_schedules
    ADD CONSTRAINT ac_schedules_owner_ticket_key UNIQUE (owner, ticket);


--
-- Name: ac_schedules ac_schedules_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.ac_schedules
    ADD CONSTRAINT ac_schedules_pkey PRIMARY KEY (id);


--
-- Name: business_templates business_templates_code_key; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.business_templates
    ADD CONSTRAINT business_templates_code_key UNIQUE (code);


--
-- Name: business_templates business_templates_pkey; Type: CONSTRAINT; Schema: public; Owner: -
--

ALTER TABLE ONLY public.business_templates
    ADD CONSTRAINT business_templates_pkey PRIMARY KEY (id);


--
-- Name: ac_next_schedule; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ac_next_schedule ON public.ac_schedules USING btree (state, next_ms);


--
-- Name: ac_next_wake; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ac_next_wake ON public.ac_environments USING btree (next_ms);


--
-- Name: ac_run_owner; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ac_run_owner ON public.ac_runs USING btree (owner, created_ms);


--
-- Name: ac_run_queue; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ac_run_queue ON public.ac_runs USING btree (state, created_ms);


--
-- Name: ac_sandbox_keys_account; Type: INDEX; Schema: public; Owner: -
--

CREATE INDEX ac_sandbox_keys_account ON public.ac_sandbox_keys USING btree (account, created_ms);


--
-- PostgreSQL database dump complete
--

\unrestrict mPMP3iPlXbBBMHgKPVwtdorfTKjvENhh42MuiwU2HXtpP1EdtG55yJji7fvFXAN
