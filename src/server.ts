import express from "express";
import path from "path";
import { Pool } from "pg";

const app = express();
const port = process.env.PORT || 3000;

const connectionString =
  process.env.DATABASE_URL ||
  "postgresql://questgiver:password@db:5432/questgiver";
const pool = new Pool({ connectionString });

app.use(express.json());

const publicPath = path.join(__dirname, "public");
app.use(express.static(publicPath));

app.get("/", (req, res) => {
  res.sendFile(path.join(publicPath, "index.html"));
});

app.get("/api/health", async (req, res) => {
  try {
    const result = await pool.query("SELECT NOW() as now");
    res.json({ status: "ok", time: result.rows[0].now });
  } catch (error) {
    console.error(error);
    res.status(500).json({ status: "error", error: String(error) });
  }
});

app.use((req, res, next) => {
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'self'; img-src 'self' https://*.tile.openstreetmap.org; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline' https://unpkg.com",
  );
  next();
});

app.listen(port, () => {
  console.log(`Server listening on http://localhost:${port}`);
});

app.post("/api/markers", async (req, res) => {
  const { lat, lng, title, description } = req.body;
  try {
    const result = await pool.query(
      "INSERT INTO markers (lat, lng, title, description) VALUES ($1, $2, $3, $4) RETURNING *",
      [lat, lng, title, description],
    );
    res.json(result.rows[0]);
  } catch (err) {
    console.error(err);
    res.status(500).json({ error: "Failed to save marker" });
  }
});

app.get("/api/markers", async (req, res) => {
  try {
    const result = await pool.query("SELECT * FROM markers");
    res.json(result.rows);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch markers" });
  }
});

app.get("/api/markers/:id", async (req, res) => {
  const { id } = req.params;

  try {
    const result = await pool.query("SELECT * FROM markers WHERE id = $1", [
      id,
    ]);
    res.json(result.rows[0]);
  } catch (err) {
    res.status(500).json({ error: "Failed to fetch marker" });
  }
});
