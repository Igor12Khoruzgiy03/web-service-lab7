const express = require('express');
const router = express.Router();
const pool = require('../db');
const { requireAuth } = require('../auth');
const { avatarUpload } = require('../middleware/upload');
const fs = require('fs/promises');
const path = require('path');

// Сторінка профілю
router.get('/', requireAuth, async (req, res) => {
    const result = await pool.query('SELECT username, email, avatar FROM users WHERE id = $1', [req.session.userId]);
    res.render('profile', { user: result.rows[0], error: req.query.error });
});

// Завантаження аватара
router.post('/avatar', requireAuth, avatarUpload.single('avatar'), async (req, res) => {
    try {
        if (!req.file) return res.redirect('/profile?error=Оберіть файл');

        // 1. Шукаємо старий аватар, щоб видалити
        const userRes = await pool.query('SELECT avatar FROM users WHERE id = $1', [req.session.userId]);
        const oldAvatar = userRes.rows[0].avatar;

        if (oldAvatar) {
            try { await fs.unlink(path.join(__dirname, '..', oldAvatar)); } catch (e) {} 
        }

        // 2. Оновлюємо шлях у БД
        const avatarPath = `uploads/avatars/${req.file.filename}`;
        await pool.query('UPDATE users SET avatar = $1 WHERE id = $2', [avatarPath, req.session.userId]);

        res.redirect('/profile');
    } catch (err) {
        res.redirect(`/profile?error=${encodeURIComponent(err.message)}`);
    }
});

// Видалення аватара
router.post('/avatar/delete', requireAuth, async (req, res) => {
    const userRes = await pool.query('SELECT avatar FROM users WHERE id = $1', [req.session.userId]);
    if (userRes.rows[0].avatar) {
        try { await fs.unlink(path.join(__dirname, '..', userRes.rows[0].avatar)); } catch (e) {}
        await pool.query('UPDATE users SET avatar = NULL WHERE id = $1', [req.session.userId]);
    }
    res.redirect('/profile');
});

module.exports = router;