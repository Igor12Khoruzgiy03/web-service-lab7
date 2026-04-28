const express = require('express');
const router = express.Router();
const pool = require('../db'); 
const { requireAuth } = require('../auth'); 
const { Parser } = require('json2csv'); 

// 1. СПИСОК НОТАТОК 
router.get('/', requireAuth, async (req, res) => {
    try {
        let { tag, search, period, sort, limit, page } = req.query; // Додали tag
        
        limit = parseInt(limit) || 10;
        page = parseInt(page) || 1;
        sort = sort === 'oldest' ? 'ASC' : 'DESC';
        const offset = (page - 1) * limit;

        // --- КРОК 2: ЗМІНА SQL ДЛЯ ТЕГІВ ---
        let sql = "";
        let params = [req.session.userId];
        let paramCount = 1;

        if (tag) {
            // Якщо шукаємо за тегом, робимо JOIN
            sql = `
                SELECT n.* FROM notes n
                JOIN note_tags nt ON n.id = nt.note_id
                JOIN tags t ON nt.tag_id = t.id
                WHERE n.user_id = $1 AND t.name = $2
            `;
            params.push(tag);
            paramCount = 2;
        } else {
            // Звичайний запит, як був
            sql = `SELECT * FROM notes WHERE user_id = $1`;
        }

        // Додаємо пошук (якщо він є)
        if (search) {
            paramCount++;
            sql += ` AND (title ILIKE $${paramCount} OR content ILIKE $${paramCount})`;
            params.push(`%${search}%`);
        }

        // Фільтр по періоду
        if (period === '7d') {
            sql += ` AND created_at >= NOW() - INTERVAL '7 days'`;
        } else if (period === '30d') {
            sql += ` AND created_at >= NOW() - INTERVAL '30 days'`;
        }

        // Сортування та пагінація
        sql += ` ORDER BY created_at ${sort} LIMIT $${paramCount + 1} OFFSET $${paramCount + 2}`;
        params.push(limit, offset);

        const result = await pool.query(sql, params);

        // Рахуємо загальну кількість
        const countResult = await pool.query(`SELECT COUNT(*) FROM notes WHERE user_id = $1`, [req.session.userId]);
        const totalNotes = parseInt(countResult.rows[0].count);
        const totalPages = Math.ceil(totalNotes / limit);

        res.render('notes/list', { 
            notes: result.rows, 
            query: req.query, 
            currentPage: page,
            totalPages: totalPages
        });
    } catch (err) {
        console.error(err);
        res.status(500).send("Помилка сервера");
    }
});

// КРОК 3: СТАТИСТИКА
router.get('/stats', requireAuth, async (req, res) => {
    try {
        const uId = req.session.userId;

        const statsQuery = `
            SELECT 
                COUNT(*) as total_notes,
                COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '7 days') as last_7d,
                COUNT(*) FILTER (WHERE created_at >= NOW() - INTERVAL '30 days') as last_30d,
                AVG(LENGTH(content))::INTEGER as avg_length,
                (SELECT title FROM notes WHERE user_id = $1 ORDER BY LENGTH(title) DESC LIMIT 1) as longest_title,
                COUNT(*) FILTER (WHERE id NOT IN (SELECT note_id FROM note_tags)) as untagged_count
            FROM notes 
            WHERE user_id = $1;
        `;

        const tagsQuery = `
            SELECT t.name, COUNT(nt.note_id) as count
            FROM tags t
            JOIN note_tags nt ON t.id = nt.tag_id
            WHERE t.user_id = $1
            GROUP BY t.name
            ORDER BY count DESC
            LIMIT 5;
        `;

        const stats = await pool.query(statsQuery, [uId]);
        const topTags = await pool.query(tagsQuery, [uId]);

        res.render('notes/stats', { 
            stats: stats.rows[0], 
            topTags: topTags.rows 
        });
    } catch (err) {
        console.error(err);
        res.status(500).send("Помилка при розрахунку статистики");
    }
});

// Форма створення
router.get('/new', requireAuth, (req, res) => {
    res.render('notes/new'); 
});

// Експорт
router.get('/export/csv', requireAuth, async (req, res) => {
    try {
        const result = await pool.query('SELECT title, content, created_at FROM notes WHERE user_id = $1', [req.session.userId]);
        const fields = ['title', 'content', 'created_at'];
        const json2csvParser = new Parser({ fields });
        const csv = json2csvParser.parse(result.rows);
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename=my_notes.csv');
        res.send('\ufeff' + csv); 
    } catch (err) {
        res.status(500).send("Помилка при експорті");
    }
});
// Імпорт нотаток
const { importUpload } = require('../middleware/upload');

router.get('/import', requireAuth, (req, res) => res.render('notes/import', { result: null }));

router.post('/import', requireAuth, importUpload.single('importFile'), async (req, res) => {
    if (!req.file) return res.send("Файл не обрано");

    let items = [];
    const content = req.file.buffer.toString();

    // Парсинг
    if (req.file.mimetype === 'application/json' || req.file.originalname.endsWith('.json')) {
        items = JSON.parse(content);
    } else {
        // Простий парсинг CSV
        const lines = content.split('\n').slice(1); // пропускаємо заголовок
        items = lines.map(line => {
            const [title, body, tags] = line.split(',').map(s => s?.replace(/"/g, '').trim());
            return { title, body, tags: tags ? tags.split(';') : [] };
        });
    }

    let success = 0;
    let skipped = 0;
    const client = await pool.connect();

    try {
        await client.query('BEGIN');
        for (let item of items.slice(0, 200)) {
            if (!item.title) { skipped++; continue; }

            const noteRes = await client.query(
                'INSERT INTO notes (user_id, title, content) VALUES ($1, $2, $3) RETURNING id',
                [req.session.userId, item.title, item.body || '']
            );
            
            // Тут можна додати логіку збереження тегів (як у 5 лабі)
            success++;
        }
        await client.query('COMMIT');
        res.render('notes/import', { result: { success, skipped } });
    } catch (e) {
        await client.query('ROLLBACK');
        res.status(500).send("Помилка імпорту");
    } finally {
        client.release();
    }
});

// 3. Збереження нової нотатки
router.post('/', requireAuth, async (req, res) => {
    const { title, content, tags } = req.body; // Очікуємо рядок тегів через кому
    const client = await pool.connect(); // Беремо окреме з'єднання для транзакції

    try {
        await client.query('BEGIN'); // ПОЧАТОК ТРАНЗАКЦІЇ

        // 1. Створюємо нотатку
        const noteResult = await client.query(
            'INSERT INTO notes (user_id, title, content) VALUES ($1, $2, $3) RETURNING id',
            [req.session.userId, title, content]
        );
        const noteId = noteResult.rows[0].id;

        // 2. Обробляємо теги, якщо вони є
        if (tags && tags.trim().length > 0) {
            const tagNames = tags.split(',').map(t => t.trim().toLowerCase()).filter(t => t !== "");

            for (const name of tagNames) {
                // Додаємо тег, якщо такого ще немає (ON CONFLICT для унікальності)
                const tagResult = await client.query(
                    'INSERT INTO tags (user_id, name) VALUES ($1, $2) ON CONFLICT (user_id, name) DO UPDATE SET name = EXCLUDED.name RETURNING id',
                    [req.session.userId, name]
                );
                const tagId = tagResult.rows[0].id;

                // Зв'язуємо нотатку з тегом
                await client.query(
                    'INSERT INTO note_tags (note_id, tag_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
                    [noteId, tagId]
                );
            }
        }

        await client.query('COMMIT'); // ВСЕ ОК - ЗБЕРІГАЄМО
        res.redirect('/notes');
    } catch (err) {
        await client.query('ROLLBACK'); // ПОМИЛКА - ВІДМІНЯЄМО ВСЕ
        console.error("Помилка транзакції:", err);
        res.status(500).send("Не вдалося зберегти нотатку з тегами");
    } finally {
        client.release(); // Звільняємо з'єднання
    }
});

// 4. Видалення
router.post('/:id/delete', requireAuth, async (req, res) => {
    await pool.query('DELETE FROM notes WHERE id = $1 AND user_id = $2', [req.params.id, req.session.userId]);
    res.redirect('/notes');
});

// 5. Форма редагування
router.get('/:id/edit', requireAuth, async (req, res) => {
    const result = await pool.query('SELECT * FROM notes WHERE id = $1 AND user_id = $2', [req.params.id, req.session.userId]);
    if (result.rows.length === 0) return res.send("Нотатку не знайдено");
    res.render('notes/edit', { note: result.rows[0] });
});

// 6. Оновлення нотатки
router.post('/:id', requireAuth, async (req, res) => {
    const { title, content } = req.body;
    await pool.query('UPDATE notes SET title = $1, content = $2 WHERE id = $3 AND user_id = $4', [title, content, req.params.id, req.session.userId]);
    res.redirect('/notes');
});

module.exports = router;