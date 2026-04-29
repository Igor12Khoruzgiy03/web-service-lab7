const express = require('express');
const router = express.Router();
const pool = require('../db');
const { requireAuth } = require('./auth');
const { avatarUpload } = require('../middleware/upload');
const path = require('path');
const bcrypt = require('bcryptjs'); 

const fs = require('fs/promises');

// Сторінка профілю
router.get('/', requireAuth, async (req, res) => {
    const result = await pool.query('SELECT username, email, avatar FROM users WHERE id = $1', [req.session.userId]);
    res.render('profile', { user: result.rows[0], error: req.query.error });
});
// 1. Зміна імені та Email
router.post('/info', requireAuth, async (req, res) => {
    const { username, email } = req.body;
    const userId = req.session.userId;

    try {
        // Перевірка на унікальність серед ІНШИХ користувачів
        const conflict = await pool.query(
            'SELECT id FROM users WHERE (username = $1 OR email = $2) AND id != $3',
            [username, email, userId]
        );

        if (conflict.rows.length > 0) {
            return res.render('profile', { user: req.body, error: 'Це ім’я або email вже зайняті' });
        }

        await pool.query('UPDATE users SET username = $1, email = $2 WHERE id = $3', [username, email, userId]);
        req.session.username = username; // оновлюємо сесію
        res.redirect('/profile?success=Дані оновлено');
    } catch (err) {
        res.render('profile', { user: req.body, error: 'Помилка оновлення' });
    }
});

// 2. Зміна пароля
router.post('/password', requireAuth, async (req, res) => {
    const { currentPassword, newPassword, confirmPassword } = req.body;
    const userId = req.session.userId;

    try {
        if (newPassword !== confirmPassword) throw new Error("Паролі не збігаються");
        if (newPassword.length < 8) throw new Error("Новий пароль має бути від 8 символів");

        const userRes = await pool.query('SELECT password FROM users WHERE id = $1', [userId]);
        const match = await bcrypt.compare(currentPassword, userRes.rows[0].password);
        
        if (!match) throw new Error("Поточний пароль невірний");

        const newHash = await bcrypt.hash(newPassword, 12);
        await pool.query('UPDATE users SET password = $1 WHERE id = $2', [newHash, userId]);

        res.redirect('/profile?success=Пароль змінено');
    } catch (err) {
        const result = await pool.query('SELECT username, email, avatar FROM users WHERE id = $1', [userId]);
        res.render('profile', { user: result.rows[0], error: err.message });
    }
});

// 3. Видалення акаунту
router.post('/delete', requireAuth, async (req, res) => {
    const { password } = req.body;
    const userId = req.session.userId;

    try {
        const userRes = await pool.query('SELECT password, avatar FROM users WHERE id = $1', [userId]);
        const match = await bcrypt.compare(password, userRes.rows[0].password);

        if (!match) throw new Error("Невірний пароль для видалення");

        // Видаляємо аватар
        if (userRes.rows[0].avatar) {
            try { await fs.unlink(path.join(__dirname, '..', userRes.rows[0].avatar)); } catch (e) {}
        }

        await pool.query('DELETE FROM users WHERE id = $1', [userId]);
        req.session.destroy(() => res.redirect('/auth/login'));
    } catch (err) {
        const result = await pool.query('SELECT username, email, avatar FROM users WHERE id = $1', [userId]);
        res.render('profile', { user: result.rows[0], error: err.message });
    }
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