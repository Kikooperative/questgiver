--
-- PostgreSQL database dump
--

\restrict yNVYU2hDKvHWW1DFOa9QohwqXt23JyNE4CG3oHtdsDwO1Xico8pHVl0lYb6p6jT

-- Dumped from database version 15.17 (Debian 15.17-1.pgdg13+1)
-- Dumped by pg_dump version 15.17 (Debian 15.17-1.pgdg13+1)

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

SET default_tablespace = '';

SET default_table_access_method = heap;

--
-- Name: markers; Type: TABLE; Schema: public; Owner: questgiver
--

CREATE TABLE public.markers (
    id integer NOT NULL,
    lat double precision NOT NULL,
    lng double precision NOT NULL,
    title text,
    description text,
    created_at timestamp without time zone DEFAULT now()
);


ALTER TABLE public.markers OWNER TO questgiver;

--
-- Name: markers_id_seq; Type: SEQUENCE; Schema: public; Owner: questgiver
--

CREATE SEQUENCE public.markers_id_seq
    AS integer
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;


ALTER TABLE public.markers_id_seq OWNER TO questgiver;

--
-- Name: markers_id_seq; Type: SEQUENCE OWNED BY; Schema: public; Owner: questgiver
--

ALTER SEQUENCE public.markers_id_seq OWNED BY public.markers.id;


--
-- Name: markers id; Type: DEFAULT; Schema: public; Owner: questgiver
--

ALTER TABLE ONLY public.markers ALTER COLUMN id SET DEFAULT nextval('public.markers_id_seq'::regclass);


--
-- Name: markers markers_pkey; Type: CONSTRAINT; Schema: public; Owner: questgiver
--

ALTER TABLE ONLY public.markers
    ADD CONSTRAINT markers_pkey PRIMARY KEY (id);


--
-- PostgreSQL database dump complete
--

\unrestrict yNVYU2hDKvHWW1DFOa9QohwqXt23JyNE4CG3oHtdsDwO1Xico8pHVl0lYb6p6jT

