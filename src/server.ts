/**
 * Express API server for QuestGiver
 * serves the browser app from src/public
 * exposes REST endpoints that the frontend calls
 * reads and writes posrgresql records for users, markers, comments, favorites, and tags
 */
import express from "express";
import path from "path";
import { pool } from "./db";
import {
  hashPassword,
  verifyPassword,
  createToken,
  authMiddleware,
  optionalAuthMiddleware,
  activeAccountMiddleware,
  adminMiddleware,
} from "./auth";
import { containsBanned, suspiciousWordSignals } from "./moderation";

export const app = express();
export default app;

app.use(express.json());

const publicPath = path.join(__dirname, "./public");
app.use(express.static(publicPath));
app.use("/api", async (_req, res, next) => {
  try {
    await initializeDatabase();
    next();
  } catch (error) {
    console.error("database initialization failed:", error);
    res.status(503).json({ error: "Service temporarily unavailable" });
  }
});

function parseImageUrl(value: unknown): string | null {
  if (!value) return null;
  try {
    const url = new URL(String(value));
    if (
      !["http:", "https:"].includes(url.protocol) ||
      !/\.(png|jpe?g|gif|webp|avif)$/i.test(url.pathname)
    ) {
      return null;
    }
    return url.toString();
  } catch {
    return null;
  }
}

function parsePrice(value: unknown): number | null {
  if (
    value === null ||
    value === undefined ||
    !/^\d{1,8}(?:\.\d{1,2})?$/.test(String(value).trim())
  ) {
    return null;
  }
  return Number(value);
}

function isValidDateOnly(value: unknown): value is string {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return false;
  }
  const parsed = new Date(`${value}T00:00:00.000Z`);
  return (
    !Number.isNaN(parsed.getTime()) &&
    parsed.toISOString().slice(0, 10) === value
  );
}

function validateAvailability(from: unknown, to: unknown): string | null {
  if (from && !isValidDateOnly(from)) return "Invalid availability start date";
  if (to && !isValidDateOnly(to)) return "Invalid availability end date";
  if (from && to && String(from) > String(to)) {
    return "Availability start must be on or before its end";
  }
  return null;
}

async function replaceMarkerTags(client: any, markerId: number, tags: unknown) {
  await client.query("DELETE FROM marker_tags WHERE marker_id=$1", [markerId]);
  if (!Array.isArray(tags)) return;
  for (const tag of tags) {
    const name = String(tag).trim().toLowerCase();
    if (!name) continue;
    await client.query(
      "INSERT INTO tags (name) VALUES ($1) ON CONFLICT (name) DO NOTHING",
      [name],
    );
    const result = await client.query("SELECT id FROM tags WHERE name=$1", [
      name,
    ]);
    await client.query(
      "INSERT INTO marker_tags (marker_id, tag_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
      [markerId, result.rows[0].id],
    );
  }
}

async function updateMarkerReview(markerId: number, client: any = pool) {
  const result = await client.query(
    `SELECT m.user_id, m.sent_to_admin_at,
      (SELECT COUNT(*)::int FROM marker_reports mr WHERE mr.marker_id=m.id) AS report_count,
      COALESCE(u.is_banned,false) AS user_banned
     FROM markers m JOIN users u ON u.id=m.user_id WHERE m.id=$1`,
    [markerId],
  );
  const marker = result.rows[0];
  if (!marker) return;
  const queued = marker.report_count >= 6;
  await client.query(
    `UPDATE markers SET is_hidden=$2,
      sent_to_admin_at=CASE WHEN $3 THEN COALESCE(sent_to_admin_at,NOW()) ELSE NULL END
     WHERE id=$1`,
    [markerId, queued || marker.user_banned, queued],
  );
  if (queued && !marker.sent_to_admin_at) {
    const tags = await client.query(
      "SELECT tag_id FROM marker_tags WHERE marker_id=$1",
      [markerId],
    );
    for (const { tag_id } of tags.rows) {
      await client.query(
        `INSERT INTO suspicious_tag_scores (tag_id,score) VALUES ($1,1)
         ON CONFLICT (tag_id) DO UPDATE SET score=suspicious_tag_scores.score+1, updated_at=NOW()`,
        [tag_id],
      );
    }
  }
}

async function updateUserReview(userId: number, client: any = pool) {
  const result = await client.query(
    "SELECT COUNT(*)::int AS report_count FROM user_reports WHERE reported_user_id=$1",
    [userId],
  );
  const restricted = result.rows[0].report_count >= 10;
  await client.query("UPDATE users SET is_banned=$2 WHERE id=$1", [
    userId,
    restricted,
  ]);
  const markers = await client.query(
    "SELECT id FROM markers WHERE user_id=$1",
    [userId],
  );
  for (const marker of markers.rows) {
    await updateMarkerReview(marker.id, client);
  }
}

async function updateCommentReview(commentId: number, client: any = pool) {
  const result = await client.query(
    "SELECT COUNT(*)::int AS report_count FROM comment_reports WHERE comment_id=$1",
    [commentId],
  );
  await client.query("UPDATE comments SET is_hidden=$2 WHERE id=$1", [
    commentId,
    result.rows[0].report_count >= 2,
  ]);
}

async function refreshAllReviewState(client: any = pool) {
  await client.query(`UPDATE users u SET is_banned=(
    SELECT COUNT(*) >= 10 FROM user_reports ur WHERE ur.reported_user_id=u.id
  )`);
  const markers = await client.query("SELECT id FROM markers");
  for (const marker of markers.rows) {
    await updateMarkerReview(marker.id, client);
  }
  const comments = await client.query("SELECT id FROM comments");
  for (const comment of comments.rows) {
    await updateCommentReview(comment.id, client);
  }
}

async function reportLock(
  client: any,
  targetType: string,
  targetId: number,
  reporterId: number,
) {
  await reportTargetLock(client, targetType, targetId);
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `${targetType}:${targetId}:${reporterId}`,
  ]);
}

async function reportTargetLock(
  client: any,
  targetType: string,
  targetId: number,
) {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))", [
    `${targetType}:${targetId}`,
  ]);
}

async function deleteMarkerData(client: any, markerId: number) {
  await client.query(
    "DELETE FROM comment_reports WHERE comment_id IN (SELECT id FROM comments WHERE marker_id=$1)",
    [markerId],
  );
  await client.query("DELETE FROM comments WHERE marker_id=$1", [markerId]);
  await client.query("DELETE FROM marker_reports WHERE marker_id=$1", [
    markerId,
  ]);
  await client.query("DELETE FROM favorite_markers WHERE marker_id=$1", [
    markerId,
  ]);
  await client.query("DELETE FROM marker_tags WHERE marker_id=$1", [markerId]);
  await client.query("DELETE FROM markers WHERE id=$1", [markerId]);
}

// AUTH - the browser stores the JWT and sends it as a bearer token

app.post("/api/register", async (req, res) => {
  const { username, password } = req.body;

  const hash = await hashPassword(password);

  try {
    const result = await pool.query(
      "INSERT INTO users (username, password_hash) VALUES ($1,$2) RETURNING id, username",
      [username, hash],
    );

    res.json(result.rows[0]);
  } catch (err) {
    console.error("Register error", err);
    res.status(400).json({ error: "user exists or DB error" });
  }
});

app.post("/api/login", async (req, res) => {
  const { username, password } = req.body;

  try {
    const result = await pool.query("SELECT * FROM users WHERE username=$1", [
      username,
    ]);

    const user = result.rows[0];
    if (!user) return res.status(401).json({ error: "invalid login" });

    const valid = await verifyPassword(password, user.password_hash);
    if (!valid) return res.status(401).json({ error: "invalid login" });

    const token = createToken(user.id);
    res.json({ token });
  } catch (err) {
    console.error("Login error", err);
    res.status(500).json({ error: "Login failed" });
  }
});

app.get("/api/me", authMiddleware, async (req: any, res) => {
  const result = await pool.query(
    "SELECT id, username, is_admin FROM users WHERE id=$1",
    [req.user.id],
  );

  res.json(result.rows[0]);
});

app.patch("/api/users/me", authMiddleware, async (req: any, res) => {
  const bio = String(req.body.bio || "").trim();
  if (bio.length > 500) {
    return res
      .status(400)
      .json({ error: "profile bio must be 500 characters or under" });
  }
  const result = await pool.query(
    "UPDATE users SET bio=$1 WHERE id=$2 RETURNING id, username, bio",
    [bio, req.user.id],
  );
  res.json(result.rows[0]);
});

app.post("/api/users/:id(\\d+)/hide", authMiddleware, async (req: any, res) => {
  const hiddenUserId = Number(req.params.id);
  if (hiddenUserId === Number(req.user.id)) {
    return res.status(400).json({ error: "cannot hide your own account" });
  }
  const target = await pool.query("SELECT id FROM users WHERE id=$1", [
    hiddenUserId,
  ]);
  if (!target.rows[0]) return res.status(404).json({ error: "user not found" });
  await pool.query(
    "INSERT INTO hidden_users (user_id,hidden_user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
    [req.user.id, hiddenUserId],
  );
  res.json({ ok: true });
});

app.delete(
  "/api/users/:id(\\d+)/hide",
  authMiddleware,
  async (req: any, res) => {
    await pool.query(
      "DELETE FROM hidden_users WHERE user_id=$1 AND hidden_user_id=$2",
      [req.user.id, req.params.id],
    );
    res.json({ ok: true });
  },
);

app.post("/api/tags/:name/hide", authMiddleware, async (req: any, res) => {
  const name = String(req.params.name || "")
    .trim()
    .toLowerCase();
  const tag = await pool.query("SELECT id FROM tags WHERE name=$1", [name]);
  if (!tag.rows[0]) return res.status(404).json({ error: "tag not found" });
  await pool.query(
    "INSERT INTO user_hidden_tags (user_id,tag_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
    [req.user.id, tag.rows[0].id],
  );
  res.json({ ok: true });
});

app.delete("/api/tags/:name/hide", authMiddleware, async (req: any, res) => {
  const name = String(req.params.name || "")
    .trim()
    .toLowerCase();
  await pool.query(
    "DELETE FROM user_hidden_tags WHERE user_id=$1 AND tag_id=(SELECT id FROM tags WHERE name=$2)",
    [req.user.id, name],
  );
  res.json({ ok: true });
});

app.get("/api/tags/suggestions", async (req: any, res) => {
  try {
    const prefix = String(req.query.prefix ?? "")
      .trim()
      .toLowerCase();
    const selected = Array.from(
      new Set(
        String(req.query.selected ?? "")
          .split(",")
          .map((tag) => tag.trim().toLowerCase())
          .filter(Boolean),
      ),
    );

    const popularResult = await pool.query(
      `SELECT t.name, COUNT(mt.marker_id)::int AS usage
       FROM tags t
       LEFT JOIN marker_tags mt ON mt.tag_id=t.id
       WHERE LEFT(LOWER(t.name), LENGTH($1)) = $1
         AND NOT (LOWER(t.name) = ANY($2::text[]))
       GROUP BY t.name
       ORDER BY usage DESC, t.name ASC
       LIMIT 5`,
      [prefix, selected],
    );

    const relatedResult = selected.length
      ? await pool.query(
          `SELECT t.name, COUNT(DISTINCT mt.marker_id)::int AS co_occurrences
           FROM marker_tags mt
           JOIN tags t ON t.id=mt.tag_id
           WHERE mt.marker_id IN (
             SELECT DISTINCT mt2.marker_id
             FROM marker_tags mt2
             JOIN tags st ON st.id=mt2.tag_id
             WHERE LOWER(st.name) = ANY($1::text[])
           )
           AND NOT (LOWER(t.name) = ANY($1::text[]))
           GROUP BY t.name
           ORDER BY co_occurrences DESC, t.name ASC
           LIMIT 5`,
          [selected],
        )
      : { rows: [] as Array<{ name: string }> };

    res.json({
      popular: popularResult.rows.map((row) => row.name),
      related: relatedResult.rows.map((row) => row.name),
    });
  } catch (error) {
    console.error("tag suggestion error", error);
    res.status(500).json({ error: "couldn't load tag suggestions" });
  }
});

app.get(
  "/api/users/:id/profile",
  optionalAuthMiddleware,
  async (req: any, res) => {
    try {
      const userId = Number(req.params.id);
      if (!Number.isInteger(userId) || userId < 1) {
        return res.status(400).json({ error: "Invalid user id" });
      }
      const userResult = await pool.query(
        "SELECT id, username, display_name, bio, created_at FROM users WHERE id=$1",
        [userId],
      );
      if (!userResult.rows[0])
        return res.status(404).json({ error: "Not Found" });

      const isSelf = req.user?.id === userId;
      const [
        favorites,
        markers,
        favoritePosts,
        comments,
        isFavoriteResult,
        isHiddenResult,
        hiddenUsers,
        hiddenTags,
      ] = await Promise.all([
        pool.query(
          `SELECT u.id, u.username FROM favorite_users f JOIN users u ON u.id=f.favorite_user_id WHERE f.user_id=$1 ORDER BY u.username`,
          [userId],
        ),
        pool.query(
          `SELECT m.id, m.title, m.description, m.image_url, m.price, m.available_from, m.available_to, m.lat, m.lng, m.created_at, ARRAY(SELECT t.name FROM marker_tags mt JOIN tags t ON t.id=mt.tag_id WHERE mt.marker_id=m.id ORDER BY t.name) AS tags FROM markers m WHERE m.user_id=$1 AND ($2::boolean OR (m.is_hidden=false AND NOT EXISTS (SELECT 1 FROM users pu WHERE pu.id=m.user_id AND pu.is_banned))) ORDER BY m.created_at DESC`,
          [userId, isSelf],
        ),
        pool.query(
          `SELECT m.id, m.title, m.description, m.image_url, m.price, m.available_from, m.available_to, m.lat, m.lng, m.created_at, ARRAY(SELECT t.name FROM marker_tags mt JOIN tags t ON t.id=mt.tag_id WHERE mt.marker_id=m.id ORDER BY t.name) AS tags FROM favorite_markers f JOIN markers m ON m.id=f.marker_id JOIN users pu ON pu.id=m.user_id WHERE f.user_id=$1 AND m.is_hidden=false AND pu.is_banned=false ORDER BY f.created_at DESC`,
          [userId],
        ),
        pool.query(
          `SELECT c.id, c.marker_id, CASE WHEN c.is_hidden THEN '[Comment hidden after reports]' ELSE c.body END AS body, c.created_at, m.title AS marker_title FROM comments c JOIN markers m ON m.id=c.marker_id WHERE c.user_id=$1 ORDER BY c.created_at DESC`,
          [userId],
        ),
        req.user && !isSelf
          ? pool.query(
              "SELECT 1 FROM favorite_users WHERE user_id=$1 AND favorite_user_id=$2",
              [req.user.id, userId],
            )
          : Promise.resolve({ rows: [] }),
        req.user && !isSelf
          ? pool.query(
              "SELECT 1 FROM hidden_users WHERE user_id=$1 AND hidden_user_id=$2",
              [req.user.id, userId],
            )
          : Promise.resolve({ rows: [] }),
        isSelf
          ? pool.query(
              "SELECT u.id,u.username FROM hidden_users h JOIN users u ON u.id=h.hidden_user_id WHERE h.user_id=$1 ORDER BY u.username",
              [userId],
            )
          : Promise.resolve({ rows: [] }),
        isSelf
          ? pool.query(
              "SELECT t.name FROM user_hidden_tags h JOIN tags t ON t.id=h.tag_id WHERE h.user_id=$1 ORDER BY t.name",
              [userId],
            )
          : Promise.resolve({ rows: [] }),
      ]);
      res.json({
        ...userResult.rows[0],
        is_self: isSelf,
        is_favorite: isFavoriteResult.rows.length > 0,
        is_hidden: isHiddenResult.rows.length > 0,
        favorite_users: favorites.rows,
        markers: markers.rows,
        favorite_posts: favoritePosts.rows,
        hidden_users: hiddenUsers.rows,
        hidden_tags: hiddenTags.rows.map((row) => row.name),
        comments: isSelf ? comments.rows : [],
      });
    } catch (err) {
      console.error("Profile error", err);
      res.status(500).json({ error: "Failed to load profile" });
    }
  },
);

// markers are posts pinned to the map

app.post(
  "/api/markers",
  authMiddleware,
  activeAccountMiddleware,
  async (req: any, res) => {
    const {
      lat,
      lng,
      title,
      description,
      tags,
      image_url,
      price: inputPrice,
      available_from,
      available_to,
    } = req.body;

    if (!String(title || "").trim() || !String(description || "").trim()) {
      return res
        .status(400)
        .json({ error: "title and description are required" });
    }
    const price = parsePrice(inputPrice);
    if (price === null) {
      return res
        .status(400)
        .json({ error: "enter a valid non-negative price" });
    }
    const availabilityError = validateAvailability(
      available_from,
      available_to,
    );
    if (availabilityError)
      return res.status(400).json({ error: availabilityError });
    if (!available_from || !available_to) {
      return res
        .status(400)
        .json({ error: "both activity dates are required" });
    }
    const imageUrl = parseImageUrl(image_url);
    if (image_url && !imageUrl) {
      return res.status(400).json({
        error: "image links must end in a supported image file extension",
      });
    }

    if (containsBanned(title) || containsBanned(description)) {
      return res.status(400).json({ error: "bad content" });
    }

    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const insertMarker = await client.query(
        "INSERT INTO markers (user_id,lat,lng,title,description,image_url,price,available_from,available_to) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *",
        [
          req.user.id,
          lat,
          lng,
          title.trim(),
          description.trim(),
          imageUrl,
          price,
          available_from || null,
          available_to || null,
        ],
      );

      const marker = insertMarker.rows[0];
      await replaceMarkerTags(client, marker.id, tags);

      const textSignals = suspiciousWordSignals(`${title} ${description}`);
      const tagSignal = await client.query(
        `SELECT COALESCE(AVG(COALESCE(sts.score,0)),0)::numeric AS average FROM marker_tags mt LEFT JOIN suspicious_tag_scores sts ON sts.tag_id=mt.tag_id WHERE mt.marker_id=$1`,
        [marker.id],
      );
      const averageTagScore = Number(tagSignal.rows[0]?.average || 0);
      if (averageTagScore >= 3) textSignals.push("Suspicious tag history");
      if (averageTagScore >= 7) textSignals.push("High suspicious tag history");
      for (const reason of [...new Set(textSignals)].slice(0, 3)) {
        await client.query(
          "INSERT INTO marker_reports (marker_id,reporter_id,reason,source) VALUES ($1,NULL,$2,'automod')",
          [marker.id, `Automatic moderation: ${reason}`],
        );
      }
      await updateMarkerReview(marker.id, client);

      await client.query("COMMIT");
      res.json(marker);
    } catch (err) {
      await client.query("ROLLBACK");
      console.error(err);
      res.status(500).json({ error: "Failed to create marker" });
    } finally {
      client.release();
    }
  },
);

app.get("/api/markers", optionalAuthMiddleware, async (req: any, res) => {
  const result = await pool.query(
    `SELECT m.* FROM markers m JOIN users u ON u.id=m.user_id
     WHERE m.is_hidden=false AND u.is_banned=false
       AND ($1::int IS NULL OR NOT EXISTS (SELECT 1 FROM hidden_users hu WHERE hu.user_id=$1 AND hu.hidden_user_id=m.user_id))
       AND ($1::int IS NULL OR NOT EXISTS (SELECT 1 FROM marker_tags mt JOIN user_hidden_tags ht ON ht.tag_id=mt.tag_id AND ht.user_id=$1 WHERE mt.marker_id=m.id))`,
    [req.user?.id ?? null],
  );
  res.json(result.rows);
});

app.get(
  "/api/markers/:id(\\d+)",
  optionalAuthMiddleware,
  async (req: any, res) => {
    const result = await pool.query(
      `SELECT m.*, u.username, u.is_banned AS owner_is_banned FROM markers m JOIN users u ON u.id=m.user_id WHERE m.id=$1`,
      [req.params.id],
    );

    const marker = result.rows[0];
    if (!marker) return res.status(404).json({ error: "Not found" });
    if (
      (marker.is_hidden || marker.owner_is_banned) &&
      Number(req.user?.id) !== Number(marker.user_id) &&
      !req.user?.is_admin
    ) {
      return res.status(404).json({ error: "Not found" });
    }
    if (req.user) {
      const favorite = await pool.query(
        "SELECT 1 FROM favorite_markers WHERE user_id=$1 AND marker_id=$2",
        [req.user.id, marker.id],
      );
      marker.is_favorited = favorite.rows.length > 0;
      marker.is_owner = req.user.id === marker.user_id;
      marker.viewer_id = req.user.id;
    } else {
      marker.is_favorited = false;
      marker.is_owner = false;
      marker.viewer_id = null;
    }

    // load tags and comments
    const tagsRes = await pool.query(
      `SELECT t.name FROM tags t JOIN marker_tags mt ON t.id=mt.tag_id WHERE mt.marker_id=$1`,
      [marker.id],
    );
    const commentsRes = await pool.query(
      `SELECT c.id,c.marker_id,c.user_id,CASE WHEN c.is_hidden THEN '[Comment hidden after reports]' ELSE c.body END AS body,c.created_at,c.is_hidden,u.username,u.display_name FROM comments c JOIN users u ON u.id=c.user_id WHERE c.marker_id=$1 ORDER BY c.created_at ASC`,
      [marker.id],
    );

    marker.tags = tagsRes.rows.map((r) => r.name);
    marker.comments = commentsRes.rows;

    res.json(marker);
  },
);

app.patch("/api/markers/:id(\\d+)", authMiddleware, async (req: any, res) => {
  const {
    title,
    description,
    tags,
    image_url,
    price: inputPrice,
    available_from,
    available_to,
  } = req.body;
  if (!String(title || "").trim() || !String(description || "").trim()) {
    return res
      .status(400)
      .json({ error: "Title and description are required" });
  }
  const price = parsePrice(inputPrice);
  if (price === null) {
    return res.status(400).json({ error: "Enter a valid non-negative price" });
  }
  const availabilityError = validateAvailability(available_from, available_to);
  if (availabilityError)
    return res.status(400).json({ error: availabilityError });
  if (!available_from || !available_to) {
    return res.status(400).json({ error: "Both activity dates are required" });
  }
  const imageUrl = parseImageUrl(image_url);
  if (image_url && !imageUrl) {
    return res.status(400).json({
      error: "Image links must end in a supported image file extension",
    });
  }
  if (containsBanned(title) || containsBanned(description)) {
    return res.status(400).json({ error: "Bad content" });
  }

  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const updated = await client.query(
      `UPDATE markers SET title=$1, description=$2, image_url=$3, price=$4, available_from=$5, available_to=$6 WHERE id=$7 AND user_id=$8 RETURNING *`,
      [
        title.trim(),
        description.trim(),
        imageUrl,
        price,
        available_from || null,
        available_to || null,
        req.params.id,
        req.user.id,
      ],
    );
    if (!updated.rows[0]) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "Post not found or not yours" });
    }
    await replaceMarkerTags(client, Number(req.params.id), tags);
    await client.query("COMMIT");
    res.json(updated.rows[0]);
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Post update error", error);
    res.status(500).json({ error: "Failed to update post" });
  } finally {
    client.release();
  }
});

app.delete("/api/markers/:id(\\d+)", authMiddleware, async (req: any, res) => {
  const result = await pool.query(
    "DELETE FROM markers WHERE id=$1 AND user_id=$2 RETURNING id",
    [req.params.id, req.user.id],
  );
  if (!result.rows[0])
    return res.status(404).json({ error: "Post not found or not yours" });
  res.json({ ok: true });
});

/* COMMENTS */
app.post(
  "/api/markers/:id/comments",
  authMiddleware,
  activeAccountMiddleware,
  async (req: any, res) => {
    const { body } = req.body;
    if (!body) return res.status(400).json({ error: "Empty comment" });

    const markerId = req.params.id;
    const result = await pool.query(
      "INSERT INTO comments (marker_id,user_id,body) VALUES ($1,$2,$3) RETURNING *",
      [markerId, req.user.id, body],
    );

    res.json(result.rows[0]);
  },
);

app.patch("/api/comments/:id(\\d+)", authMiddleware, async (req: any, res) => {
  const body = String(req.body.body || "").trim();
  if (!body) return res.status(400).json({ error: "Comment cannot be empty" });
  const result = await pool.query(
    "UPDATE comments SET body=$1 WHERE id=$2 AND user_id=$3 RETURNING *",
    [body, req.params.id, req.user.id],
  );
  if (!result.rows[0])
    return res.status(404).json({ error: "Comment not found or not yours" });
  res.json(result.rows[0]);
});

app.delete("/api/comments/:id(\\d+)", authMiddleware, async (req: any, res) => {
  const result = await pool.query(
    "DELETE FROM comments WHERE id=$1 AND user_id=$2 RETURNING id",
    [req.params.id, req.user.id],
  );
  if (!result.rows[0])
    return res.status(404).json({ error: "Comment not found or not yours" });
  res.json({ ok: true });
});

app.post(
  "/api/comments/:id(\\d+)/report",
  authMiddleware,
  async (req: any, res) => {
    const reason = String(req.body.reason || "").trim();
    if (!reason)
      return res.status(400).json({ error: "A report reason is required" });
    const comment = await pool.query(
      "SELECT id,user_id FROM comments WHERE id=$1",
      [req.params.id],
    );
    if (!comment.rows[0])
      return res.status(404).json({ error: "Comment not found" });
    if (Number(comment.rows[0].user_id) === Number(req.user.id)) {
      return res
        .status(400)
        .json({ error: "You cannot report your own comment" });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await reportLock(client, "comment", Number(req.params.id), req.user.id);
      const prior = await client.query(
        "SELECT 1 FROM comment_reports WHERE comment_id=$1 AND reporter_id=$2",
        [req.params.id, req.user.id],
      );
      if (prior.rows.length) {
        await client.query("ROLLBACK");
        return res
          .status(409)
          .json({ error: "You already reported this comment" });
      }
      await client.query(
        "INSERT INTO comment_reports (comment_id, reporter_id, reason) VALUES ($1,$2,$3)",
        [req.params.id, req.user.id, reason],
      );
      await updateCommentReview(Number(req.params.id), client);
      await client.query("COMMIT");
      res.json({ ok: true });
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Comment report error", error);
      res.status(500).json({ error: "Could not report comment" });
    } finally {
      client.release();
    }
  },
);

app.post(
  "/api/markers/:id(\\d+)/report",
  authMiddleware,
  async (req: any, res) => {
    const reason = String(req.body.reason || "").trim();
    if (!reason)
      return res.status(400).json({ error: "A report reason is required" });
    const marker = await pool.query("SELECT user_id FROM markers WHERE id=$1", [
      req.params.id,
    ]);
    if (!marker.rows[0])
      return res.status(404).json({ error: "Post not found" });
    if (Number(marker.rows[0].user_id) === Number(req.user.id)) {
      return res.status(400).json({ error: "You cannot report your own post" });
    }
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await reportLock(client, "marker", Number(req.params.id), req.user.id);
      const prior = await client.query(
        "SELECT 1 FROM marker_reports WHERE marker_id=$1 AND reporter_id=$2",
        [req.params.id, req.user.id],
      );
      if (prior.rows.length) {
        await client.query("ROLLBACK");
        return res
          .status(409)
          .json({ error: "You already reported this post" });
      }
      await client.query(
        "INSERT INTO marker_reports (marker_id, reporter_id, reason, source) VALUES ($1,$2,$3,'user')",
        [req.params.id, req.user.id, reason],
      );
      await updateMarkerReview(Number(req.params.id), client);
      await client.query("COMMIT");
      res.json({ ok: true });
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Marker report error", error);
      res.status(500).json({ error: "Could not report post" });
    } finally {
      client.release();
    }
  },
);

app.post(
  "/api/users/:id(\\d+)/report",
  authMiddleware,
  async (req: any, res) => {
    const reportedUserId = Number(req.params.id);
    const reason = String(req.body.reason || "").trim();
    if (!reason)
      return res.status(400).json({ error: "A report reason is required" });
    if (reportedUserId === Number(req.user.id)) {
      return res
        .status(400)
        .json({ error: "You cannot report your own account" });
    }
    const user = await pool.query("SELECT id FROM users WHERE id=$1", [
      reportedUserId,
    ]);
    if (!user.rows[0]) return res.status(404).json({ error: "User not found" });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await reportLock(client, "user", reportedUserId, req.user.id);
      const prior = await client.query(
        "SELECT 1 FROM user_reports WHERE reported_user_id=$1 AND reporter_id=$2",
        [reportedUserId, req.user.id],
      );
      if (prior.rows.length) {
        await client.query("ROLLBACK");
        return res
          .status(409)
          .json({ error: "You already reported this user" });
      }
      await client.query(
        "INSERT INTO user_reports (reported_user_id, reporter_id, reason) VALUES ($1,$2,$3)",
        [reportedUserId, req.user.id, reason],
      );
      await updateUserReview(reportedUserId, client);
      await client.query("COMMIT");
      res.json({ ok: true });
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("User report error", error);
      res.status(500).json({ error: "Could not report user" });
    } finally {
      client.release();
    }
  },
);

/* favorite a marker */
app.post("/api/markers/:id/favorite", authMiddleware, async (req: any, res) => {
  const markerId = req.params.id;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const inserted = await client.query(
      "INSERT INTO favorite_markers (user_id,marker_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING marker_id",
      [req.user.id, markerId],
    );
    if (inserted.rows.length) {
      const tags = await client.query(
        "SELECT tag_id FROM marker_tags WHERE marker_id=$1",
        [markerId],
      );
      for (const { tag_id } of tags.rows) {
        await client.query(
          `INSERT INTO user_tag_preferences (user_id,tag_id,score) VALUES ($1,$2,1) ON CONFLICT (user_id,tag_id) DO UPDATE SET score=user_tag_preferences.score+1`,
          [req.user.id, tag_id],
        );
      }
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Favorite error", error);
    return res.status(500).json({ error: "Failed to favorite post" });
  } finally {
    client.release();
  }
  res.json({ ok: true });
});

app.delete(
  "/api/markers/:id/favorite",
  authMiddleware,
  async (req: any, res) => {
    const markerId = req.params.id;
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const removed = await client.query(
        "DELETE FROM favorite_markers WHERE user_id=$1 AND marker_id=$2 RETURNING marker_id",
        [req.user.id, markerId],
      );
      if (removed.rows.length) {
        const tags = await client.query(
          "SELECT tag_id FROM marker_tags WHERE marker_id=$1",
          [markerId],
        );
        for (const { tag_id } of tags.rows) {
          await client.query(
            "UPDATE user_tag_preferences SET score=GREATEST(score-1,0) WHERE user_id=$1 AND tag_id=$2",
            [req.user.id, tag_id],
          );
        }
      }
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Unfavorite error", error);
      return res.status(500).json({ error: "Failed to unfavorite post" });
    } finally {
      client.release();
    }
    res.json({ ok: true });
  },
);

/* Favorite a user */
app.post("/api/users/:id/favorite", authMiddleware, async (req: any, res) => {
  const favId = req.params.id;
  await pool.query(
    "INSERT INTO favorite_users (user_id,favorite_user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",
    [req.user.id, favId],
  );
  res.json({ ok: true });
});

app.delete("/api/users/:id/favorite", authMiddleware, async (req: any, res) => {
  const favId = req.params.id;
  await pool.query(
    "DELETE FROM favorite_users WHERE user_id=$1 AND favorite_user_id=$2",
    [req.user.id, favId],
  );
  res.json({ ok: true });
});

app.get(
  "/api/admin/queue",
  authMiddleware,
  adminMiddleware,
  async (_req, res) => {
    try {
      const [markers, users, comments, reports, suspiciousTags] =
        await Promise.all([
          pool.query(
            `SELECT m.id,m.title,m.description,m.user_id,u.username,m.sent_to_admin_at,
          (SELECT COUNT(*)::int FROM marker_reports r WHERE r.marker_id=m.id) AS report_count,
          ARRAY(SELECT t.name FROM marker_tags mt JOIN tags t ON t.id=mt.tag_id WHERE mt.marker_id=m.id ORDER BY t.name) AS tags
         FROM markers m JOIN users u ON u.id=m.user_id
         WHERE (SELECT COUNT(*) FROM marker_reports r WHERE r.marker_id=m.id)>=6
         ORDER BY m.sent_to_admin_at DESC NULLS LAST,m.id DESC`,
          ),
          pool.query(
            `SELECT u.id,u.username,u.created_at,
          (SELECT COUNT(*)::int FROM user_reports r WHERE r.reported_user_id=u.id) AS report_count
         FROM users u WHERE u.is_banned=true OR (SELECT COUNT(*) FROM user_reports r WHERE r.reported_user_id=u.id)>=10
         ORDER BY report_count DESC,u.username`,
          ),
          pool.query(
            `SELECT c.id,c.marker_id,c.body,c.is_hidden,c.created_at,u.username,m.title AS marker_title,
          (SELECT COUNT(*)::int FROM comment_reports r WHERE r.comment_id=c.id) AS report_count
         FROM comments c JOIN users u ON u.id=c.user_id JOIN markers m ON m.id=c.marker_id
         WHERE (SELECT COUNT(*) FROM comment_reports r WHERE r.comment_id=c.id)>=2
         ORDER BY report_count DESC,c.created_at DESC`,
          ),
          pool.query(
            `SELECT 'marker' AS type,r.id,r.marker_id AS target_id,COALESCE(m.title,'[deleted post]') AS target_label,reporter.username AS reporter,r.reason,r.source,r.created_at
         FROM marker_reports r LEFT JOIN markers m ON m.id=r.marker_id LEFT JOIN users reporter ON reporter.id=r.reporter_id
         UNION ALL
         SELECT 'user',r.id,r.reported_user_id,COALESCE(target.username,'[deleted user]'),reporter.username,r.reason,'user',r.created_at
         FROM user_reports r LEFT JOIN users target ON target.id=r.reported_user_id LEFT JOIN users reporter ON reporter.id=r.reporter_id
         UNION ALL
         SELECT 'comment',r.id,r.comment_id,COALESCE(m.title,'[deleted post]'),reporter.username,r.reason,'user',r.created_at
         FROM comment_reports r LEFT JOIN comments c ON c.id=r.comment_id LEFT JOIN markers m ON m.id=c.marker_id LEFT JOIN users reporter ON reporter.id=r.reporter_id
         ORDER BY created_at DESC`,
          ),
          pool.query(
            `SELECT t.name,s.score FROM suspicious_tag_scores s JOIN tags t ON t.id=s.tag_id ORDER BY s.score DESC,t.name`,
          ),
        ]);
      res.json({
        markers: markers.rows,
        users: users.rows,
        comments: comments.rows,
        reports: reports.rows,
        suspicious_tags: suspiciousTags.rows,
      });
    } catch (error) {
      console.error("Admin queue error", error);
      res.status(500).json({ error: "Could not load moderation queue" });
    }
  },
);

app.delete(
  "/api/admin/reports/:type/:id(\\d+)",
  authMiddleware,
  adminMiddleware,
  async (req: any, res) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const { type, id } = req.params;
      let targetId: number | null = null;
      if (type === "marker") {
        const found = await client.query(
          "SELECT marker_id FROM marker_reports WHERE id=$1",
          [id],
        );
        if (!found.rows.length) {
          await client.query("ROLLBACK");
          return res.status(404).json({ error: "Report not found" });
        }
        targetId = found.rows[0].marker_id;
        if (targetId)
          await reportTargetLock(client, "marker", Number(targetId));
        await client.query("DELETE FROM marker_reports WHERE id=$1", [id]);
        if (targetId) await updateMarkerReview(Number(targetId), client);
      } else if (type === "user") {
        const found = await client.query(
          "SELECT reported_user_id FROM user_reports WHERE id=$1",
          [id],
        );
        if (!found.rows.length) {
          await client.query("ROLLBACK");
          return res.status(404).json({ error: "Report not found" });
        }
        targetId = found.rows[0].reported_user_id;
        if (targetId) await reportTargetLock(client, "user", Number(targetId));
        await client.query("DELETE FROM user_reports WHERE id=$1", [id]);
        if (targetId) await updateUserReview(Number(targetId), client);
      } else if (type === "comment") {
        const found = await client.query(
          "SELECT comment_id FROM comment_reports WHERE id=$1",
          [id],
        );
        if (!found.rows.length) {
          await client.query("ROLLBACK");
          return res.status(404).json({ error: "Report not found" });
        }
        targetId = found.rows[0].comment_id;
        if (targetId)
          await reportTargetLock(client, "comment", Number(targetId));
        await client.query("DELETE FROM comment_reports WHERE id=$1", [id]);
        if (targetId) await updateCommentReview(Number(targetId), client);
      } else {
        await client.query("ROLLBACK");
        return res.status(400).json({ error: "Unknown report type" });
      }
      await client.query("COMMIT");
      res.json({ ok: true });
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Report dismissal error", error);
      res.status(500).json({ error: "Could not remove report" });
    } finally {
      client.release();
    }
  },
);

app.delete(
  "/api/admin/markers/:id(\\d+)",
  authMiddleware,
  adminMiddleware,
  async (req: any, res) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const found = await client.query(
        "SELECT id FROM markers WHERE id=$1 FOR UPDATE",
        [req.params.id],
      );
      if (!found.rows.length) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "Post not found" });
      }
      await deleteMarkerData(client, Number(req.params.id));
      await client.query("COMMIT");
      res.json({ ok: true });
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Admin post deletion error", error);
      res.status(500).json({ error: "Could not delete post" });
    } finally {
      client.release();
    }
  },
);

app.delete(
  "/api/admin/users/:id(\\d+)",
  authMiddleware,
  adminMiddleware,
  async (req: any, res) => {
    const userId = Number(req.params.id);
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const target = await client.query(
        "SELECT id,is_admin FROM users WHERE id=$1 FOR UPDATE",
        [userId],
      );
      if (!target.rows.length) {
        await client.query("ROLLBACK");
        return res.status(404).json({ error: "User not found" });
      }
      if (target.rows[0].is_admin) {
        const admins = await client.query(
          "SELECT COUNT(*)::int AS count FROM users WHERE is_admin=true",
        );
        if (admins.rows[0].count <= 1) {
          await client.query("ROLLBACK");
          return res
            .status(409)
            .json({ error: "Cannot delete the last admin account" });
        }
      }
      const posts = await client.query(
        "SELECT id FROM markers WHERE user_id=$1",
        [userId],
      );
      const authoredComments = await client.query(
        "SELECT id FROM comments WHERE user_id=$1",
        [userId],
      );
      for (const comment of authoredComments.rows) {
        await client.query("DELETE FROM comment_reports WHERE comment_id=$1", [
          comment.id,
        ]);
      }
      await client.query("DELETE FROM comment_reports WHERE reporter_id=$1", [
        userId,
      ]);
      await client.query(
        "DELETE FROM user_reports WHERE reporter_id=$1 OR reported_user_id=$1",
        [userId],
      );
      await client.query("DELETE FROM marker_reports WHERE reporter_id=$1", [
        userId,
      ]);
      for (const post of posts.rows)
        await deleteMarkerData(client, Number(post.id));
      await client.query("DELETE FROM comments WHERE user_id=$1", [userId]);
      await client.query(
        "DELETE FROM favorite_users WHERE user_id=$1 OR favorite_user_id=$1",
        [userId],
      );
      await client.query("DELETE FROM favorite_markers WHERE user_id=$1", [
        userId,
      ]);
      await client.query("DELETE FROM user_tag_preferences WHERE user_id=$1", [
        userId,
      ]);
      await client.query(
        "DELETE FROM hidden_users WHERE user_id=$1 OR hidden_user_id=$1",
        [userId],
      );
      await client.query("DELETE FROM user_hidden_tags WHERE user_id=$1", [
        userId,
      ]);
      await client.query("DELETE FROM users WHERE id=$1", [userId]);
      await refreshAllReviewState(client);
      await client.query("COMMIT");
      res.json({ ok: true });
    } catch (error) {
      await client.query("ROLLBACK");
      console.error("Admin user deletion error", error);
      res.status(500).json({ error: "Could not delete user" });
    } finally {
      client.release();
    }
  },
);

app.delete("/api/users/me", authMiddleware, async (req: any, res) => {
  const userId = Number(req.user.id);
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const target = await client.query(
      "SELECT id,is_admin FROM users WHERE id=$1 FOR UPDATE",
      [userId],
    );
    if (!target.rows.length) {
      await client.query("ROLLBACK");
      return res.status(404).json({ error: "User not found" });
    }
    if (target.rows[0].is_admin) {
      const admins = await client.query(
        "SELECT COUNT(*)::int AS count FROM users WHERE is_admin=true",
      );
      if (admins.rows[0].count <= 1) {
        await client.query("ROLLBACK");
        return res
          .status(409)
          .json({ error: "Cannot delete the last admin account" });
      }
    }

    const posts = await client.query(
      "SELECT id FROM markers WHERE user_id=$1",
      [userId],
    );
    const authoredComments = await client.query(
      "SELECT id FROM comments WHERE user_id=$1",
      [userId],
    );
    for (const comment of authoredComments.rows) {
      await client.query("DELETE FROM comment_reports WHERE comment_id=$1", [
        comment.id,
      ]);
    }
    await client.query("DELETE FROM comment_reports WHERE reporter_id=$1", [
      userId,
    ]);
    await client.query(
      "DELETE FROM user_reports WHERE reporter_id=$1 OR reported_user_id=$1",
      [userId],
    );
    await client.query("DELETE FROM marker_reports WHERE reporter_id=$1", [
      userId,
    ]);
    for (const post of posts.rows)
      await deleteMarkerData(client, Number(post.id));
    await client.query("DELETE FROM comments WHERE user_id=$1", [userId]);
    await client.query(
      "DELETE FROM favorite_users WHERE user_id=$1 OR favorite_user_id=$1",
      [userId],
    );
    await client.query("DELETE FROM favorite_markers WHERE user_id=$1", [
      userId,
    ]);
    await client.query("DELETE FROM user_tag_preferences WHERE user_id=$1", [
      userId,
    ]);
    await client.query(
      "DELETE FROM hidden_users WHERE user_id=$1 OR hidden_user_id=$1",
      [userId],
    );
    await client.query("DELETE FROM user_hidden_tags WHERE user_id=$1", [
      userId,
    ]);
    await client.query("DELETE FROM users WHERE id=$1", [userId]);
    await refreshAllReviewState(client);
    await client.query("COMMIT");
    res.json({ ok: true });
  } catch (error) {
    await client.query("ROLLBACK");
    console.error("Self user deletion error", error);
    res.status(500).json({ error: "Could not delete account" });
  } finally {
    client.release();
  }
});

// search combines the map filters into one query
app.get(
  "/api/markers/search",
  optionalAuthMiddleware,
  async (req: any, res) => {
    const {
      query,
      tags,
      excludeTags,
      north,
      south,
      east,
      west,
      minPrice,
      maxPrice,
      sortBy,
    } = req.query;
    const availableFrom = req.query.availableFrom ?? req.query.endDateFrom;
    const availableTo = req.query.availableTo ?? req.query.endDateTo;

    const clauses: string[] = [];
    const params: any[] = [];
    let idx = 1;

    if (req.user?.id) {
      clauses.push(
        `NOT EXISTS (SELECT 1 FROM hidden_users hu WHERE hu.user_id=$${idx} AND hu.hidden_user_id=m.user_id)`,
      );
      params.push(req.user.id);
      idx++;
      clauses.push(
        `NOT EXISTS (SELECT 1 FROM marker_tags mt JOIN user_hidden_tags ht ON ht.tag_id=mt.tag_id AND ht.user_id=$${idx} WHERE mt.marker_id=m.id)`,
      );
      params.push(req.user.id);
      idx++;
    }
    clauses.push("m.is_hidden=false");
    clauses.push(
      "EXISTS (SELECT 1 FROM users pu WHERE pu.id=m.user_id AND pu.is_banned=false)",
    );

    if (query) {
      clauses.push(`LOWER(m.title) LIKE $${idx}`);
      params.push(`%${String(query).toLowerCase()}%`);
      idx++;
    }

    if (north && south) {
      clauses.push(`m.lat <= $${idx} AND m.lat >= $${idx + 1}`);
      params.push(Number(north), Number(south));
      idx += 2;
    }
    if (east && west) {
      clauses.push(`m.lng <= $${idx} AND m.lng >= $${idx + 1}`);
      params.push(Number(east), Number(west));
      idx += 2;
    }

    if (availableFrom) {
      if (!isValidDateOnly(availableFrom)) {
        return res
          .status(400)
          .json({ error: "Invalid availability start date" });
      }
      clauses.push(
        `(m.available_to IS NULL OR m.available_to >= $${idx}::date)`,
      );
      params.push(availableFrom);
      idx++;
    }
    if (availableTo) {
      if (!isValidDateOnly(availableTo)) {
        return res.status(400).json({ error: "Invalid availability end date" });
      }
      clauses.push(
        `(m.available_from IS NULL OR m.available_from <= $${idx}::date)`,
      );
      params.push(availableTo);
      idx++;
    }

    for (const [field, operator] of [
      [minPrice, ">="],
      [maxPrice, "<="],
    ] as const) {
      if (field === undefined || field === "") continue;
      const price = parsePrice(field);
      if (price === null)
        return res.status(400).json({ error: "Invalid price range" });
      clauses.push(`m.price ${operator} $${idx}`);
      params.push(price);
      idx++;
    }
    if (
      minPrice !== undefined &&
      maxPrice !== undefined &&
      Number(minPrice) > Number(maxPrice)
    ) {
      return res
        .status(400)
        .json({ error: "Minimum price cannot exceed maximum price" });
    }

    if (tags) {
      // tags may be comma-separated
      const tagList = String(tags)
        .split(",")
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);
      if (tagList.length > 0) {
        const tagPlaceholders = tagList.map(() => `$${idx++}`).join(",");
        params.push(...tagList);
        clauses.push(
          `EXISTS (SELECT 1 FROM marker_tags mt JOIN tags t ON t.id=mt.tag_id WHERE mt.marker_id=m.id AND t.name IN (${tagPlaceholders}))`,
        );
      }
    }

    if (excludeTags) {
      const excluded = String(excludeTags)
        .split(",")
        .map((tag) => tag.trim().toLowerCase())
        .filter(Boolean);
      if (excluded.length) {
        const placeholders = excluded.map(() => `$${idx++}`).join(",");
        params.push(...excluded);
        clauses.push(
          `NOT EXISTS (SELECT 1 FROM marker_tags emt JOIN tags et ON et.id=emt.tag_id WHERE emt.marker_id=m.id AND et.name IN (${placeholders}))`,
        );
      }
    }

    let affinityField = "0::numeric AS tag_affinity";
    let orderBy = "m.created_at DESC";
    if (sortBy === "liked" && req.user?.id) {
      params.push(req.user.id);
      const userParameter = `$${idx++}`;
      affinityField = `COALESCE((SELECT AVG(COALESCE(utp.score,0)) FROM marker_tags amt LEFT JOIN user_tag_preferences utp ON utp.tag_id=amt.tag_id AND utp.user_id=${userParameter} WHERE amt.marker_id=m.id),0) AS tag_affinity`;
      orderBy = "tag_affinity DESC, m.created_at DESC";
    }

    const base = `SELECT DISTINCT m.*, ARRAY(SELECT st.name FROM marker_tags smt JOIN tags st ON st.id=smt.tag_id WHERE smt.marker_id=m.id ORDER BY st.name) AS tags, ${affinityField} FROM markers m`;

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";

    const q = `${base} ${where} ORDER BY ${orderBy} LIMIT 200`;
    const result = await pool.query(q, params);
    res.json(result.rows);
  },
);

app.post("/api/markers/import", async (req, res) => {
  const { lat, lng, title, description } = req.body;

  if (!lat || !lng || !title) {
    return res.status(400).json({ error: "Missing fields" });
  }

  const result = await pool.query(
    "INSERT INTO markers (lat,lng,title,description) VALUES ($1,$2,$3,$4) RETURNING *",
    [lat, lng, title, description],
  );

  res.json(result.rows[0]);
});

async function provisionInitialAdmin() {
  const admins = await pool.query(
    "SELECT id FROM users WHERE is_admin=true LIMIT 1",
  );
  if (admins.rows.length) return;
  const username = process.env.ADMIN_USERNAME?.trim();
  const password = process.env.ADMIN_PASSWORD;
  if (!username && !password) {
    console.warn(
      "no admin account provisioned; set ADMIN_USERNAME and ADMIN_PASSWORD to create one",
    );
    return;
  }
  if (!username || !password || password.length < 12) {
    throw new Error(
      "Initial admin requires ADMIN_USERNAME and an ADMIN_PASSWORD of at least 12 characters",
    );
  }

  const existing = await pool.query(
    "SELECT id, password_hash FROM users WHERE username=$1",
    [username],
  );
  if (existing.rows[0]) {
    const valid = await verifyPassword(
      password,
      existing.rows[0].password_hash,
    );
    if (!valid)
      throw new Error(
        "ADMIN_USERNAME exists but ADMIN_PASSWORD does not match that account",
      );
    await pool.query("UPDATE users SET is_admin=true WHERE id=$1", [
      existing.rows[0].id,
    ]);
    return;
  }

  const hash = await hashPassword(password);
  await pool.query(
    "INSERT INTO users (username,password_hash,is_admin) VALUES ($1,$2,true)",
    [username, hash],
  );
}

async function deleteExpiredPosts() {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    const expired = await client.query(
      "SELECT id FROM markers WHERE available_to < CURRENT_DATE FOR UPDATE",
    );
    for (const { id } of expired.rows) {
      await client.query(
        "DELETE FROM comment_reports WHERE comment_id IN (SELECT id FROM comments WHERE marker_id=$1)",
        [id],
      );
      await client.query("DELETE FROM comments WHERE marker_id=$1", [id]);
      await client.query("DELETE FROM marker_reports WHERE marker_id=$1", [id]);
      await client.query("DELETE FROM favorite_markers WHERE marker_id=$1", [
        id,
      ]);
      await client.query("DELETE FROM marker_tags WHERE marker_id=$1", [id]);
      await client.query("DELETE FROM markers WHERE id=$1", [id]);
    }
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

let initialization: Promise<void> | undefined;

async function initializeDatabase(): Promise<void> {
  if (!initialization) {
    initialization = (async () => {
      try {
        await pool.query("SELECT 1");
        // migrations can run again on startup
        const migrations = [
          `ALTER TABLE markers ADD COLUMN IF NOT EXISTS user_id INTEGER`,
          `ALTER TABLE markers ADD COLUMN IF NOT EXISTS end_time TIMESTAMPTZ`,
          `ALTER TABLE markers ADD COLUMN IF NOT EXISTS image_url TEXT`,
          `ALTER TABLE markers ADD COLUMN IF NOT EXISTS price NUMERIC(10,2) CHECK (price IS NULL OR price >= 0)`,
          `ALTER TABLE markers ADD COLUMN IF NOT EXISTS available_from DATE`,
          `ALTER TABLE markers ADD COLUMN IF NOT EXISTS available_to DATE`,
          `ALTER TABLE markers ADD COLUMN IF NOT EXISTS status TEXT DEFAULT 'active'`,
          `ALTER TABLE markers ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN DEFAULT false`,
          `ALTER TABLE markers ADD COLUMN IF NOT EXISTS sent_to_admin_at TIMESTAMPTZ`,
          `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_admin BOOLEAN NOT NULL DEFAULT false`,
          `ALTER TABLE users ADD COLUMN IF NOT EXISTS is_banned BOOLEAN NOT NULL DEFAULT false`,
          `ALTER TABLE comments ADD COLUMN IF NOT EXISTS is_hidden BOOLEAN NOT NULL DEFAULT false`,
          `ALTER TABLE marker_reports ADD COLUMN IF NOT EXISTS source TEXT NOT NULL DEFAULT 'user'`,

          `CREATE TABLE IF NOT EXISTS tags (id SERIAL PRIMARY KEY, name TEXT UNIQUE NOT NULL)`,
          `CREATE TABLE IF NOT EXISTS marker_tags (marker_id INTEGER NOT NULL, tag_id INTEGER NOT NULL, PRIMARY KEY(marker_id, tag_id))`,
          `CREATE TABLE IF NOT EXISTS comments (id SERIAL PRIMARY KEY, marker_id INTEGER NOT NULL, user_id INTEGER NOT NULL, body TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), is_hidden BOOLEAN NOT NULL DEFAULT false)`,
          `CREATE TABLE IF NOT EXISTS favorite_markers (user_id INTEGER NOT NULL, marker_id INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(user_id, marker_id))`,
          `CREATE TABLE IF NOT EXISTS favorite_users (user_id INTEGER NOT NULL, favorite_user_id INTEGER NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(user_id, favorite_user_id))`,
          `CREATE TABLE IF NOT EXISTS user_tag_preferences (user_id INTEGER NOT NULL, tag_id INTEGER NOT NULL, score INTEGER NOT NULL DEFAULT 1, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(user_id, tag_id))`,
          `CREATE TABLE IF NOT EXISTS marker_reports (id SERIAL PRIMARY KEY, marker_id INTEGER, reporter_id INTEGER, reason TEXT NOT NULL, source TEXT NOT NULL DEFAULT 'user', status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
          `CREATE TABLE IF NOT EXISTS comment_reports (id SERIAL PRIMARY KEY, comment_id INTEGER NOT NULL REFERENCES comments(id) ON DELETE CASCADE, reporter_id INTEGER REFERENCES users(id) ON DELETE SET NULL, reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
          `CREATE TABLE IF NOT EXISTS hidden_users (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, hidden_user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(user_id,hidden_user_id), CHECK(user_id<>hidden_user_id))`,
          `CREATE TABLE IF NOT EXISTS user_hidden_tags (user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, tag_id INTEGER NOT NULL REFERENCES tags(id) ON DELETE CASCADE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(), PRIMARY KEY(user_id,tag_id))`,
          `CREATE TABLE IF NOT EXISTS suspicious_tag_scores (tag_id INTEGER PRIMARY KEY REFERENCES tags(id) ON DELETE CASCADE, score INTEGER NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
          `CREATE INDEX IF NOT EXISTS idx_marker_reports_target ON marker_reports(marker_id)`,
          `CREATE INDEX IF NOT EXISTS idx_user_reports_target ON user_reports(reported_user_id)`,
          `CREATE INDEX IF NOT EXISTS idx_comment_reports_target ON comment_reports(comment_id)`,
          `CREATE TABLE IF NOT EXISTS user_reports (id SERIAL PRIMARY KEY, reported_user_id INTEGER, reporter_id INTEGER, reason TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`,
          `CREATE INDEX IF NOT EXISTS idx_markers_end_time ON markers(end_time)`,
          `CREATE INDEX IF NOT EXISTS idx_tags_name ON tags(LOWER(name))`,
        ];

        for (const sql of migrations) {
          try {
            await pool.query(sql);
          } catch (e) {
            // log and continue - migrations are best effort
            console.warn(
              "Migration failed (continuing):",
              e && (e as Error).message ? (e as Error).message : e,
            );
          }
        }

        await refreshAllReviewState();
        await provisionInitialAdmin();
        await deleteExpiredPosts();
      } catch (error) {
        console.error("Database connection failed:", error);
        throw error;
      }
    })();
  }

  try {
    await initialization;
  } catch (error) {
    initialization = undefined;
    throw error;
  }
}

if (require.main === module) {
  const port = Number(process.env.PORT) || 3000;
  void initializeDatabase()
    .then(() => {
      const cleanupTimer = setInterval(
        () => {
          void deleteExpiredPosts().catch((error) =>
            console.error("Expired post cleanup failed", error),
          );
        },
        60 * 60 * 1000,
      );
      cleanupTimer.unref();
      app.listen(port, () => {
        console.log(`Server running on http://localhost:${port}`);
      });
    })
    .catch(() => process.exit(1));
}
