const functions = require('firebase-functions');
const TelegramBot = require('node-telegram-bot-api');
const admin = require('firebase-admin');
const fetch = require('node-fetch');

// 1. Firebase Adminni ishga tushurish
admin.initializeApp();

const db = admin.firestore();

// 2. Tokenni sozlash (StackBlitz uchun o'zgartirish)
// Tokenni xavfsiz joyda saqlash yaxshi, lekin tezroq bajarish uchun shunday qilamiz:
const token = "8479561076:AAE2TvVHaeNhFIx1kdMlHyFmo8Gld2jx5yo"; // Buni o'zgartiring!

const bot = new TelegramBot(token, { polling: false });

// ADMIN IDNI KO'RITING (Faqat siz fayl yuklaysiz)
const ADMIN_ID = 5741457810; // O'zingizning Telegram ID'ingizni shu yerga yozing

// === 1. TXT Faylni Qabul Qilib O'qish ===
bot.on('document', async (msg) => {
    const chatId = msg.chat.id;
    
    // XAVFSIZLIK: Faqat Admin yuklay oladi
    if (chatId !== ADMIN_ID) {
        return bot.sendMessage(chatId, "⛔ Sizda ruxsat yo'q. Faqat admin test yuklay oladi.");
    }

    const fileId = msg.document.file_id;

    try {
        const fileLink = await bot.getFileLink(fileId);
        const response = await fetch(fileLink);
        const textData = await response.text();
        
        const questions = parseTextFile(textData);
        
        if (questions.length === 0) {
             return bot.sendMessage(chatId, "❌ Fayl bo'sh yoki noto'g'ri formatda.");
        }

        // Bazaga yuklash
        const quizRef = await db.collection('quizzes').add({
            title: msg.caption || 'Yangi Test',
            questions: questions,
            createdAt: admin.firestore.FieldValue.serverTimestamp()
        });

        const msgText = `✅ Test yuklandi!\n\n` +
                        `📚 Nomi: ${msg.caption || 'Sarlavhasiz'}\n` +
                        `❓ Savollar soni: ${questions.length}\n` +
                        `🆔 ID: \`${quizRef.id}\`\n\n` +
                        `Guruhda ishlash uchun:\n/startquiz ${quizRef.id}`;
        
        await bot.sendMessage(chatId, msgText, { parse_mode: 'Markdown' });
    } catch (error) {
        console.error(error);
        await bot.sendMessage(chatId, "❌ Xatolik yuz berdi. Fayl formatini tekshiring.");
    }
});

// === 2. TXT Faylni Massivga aylantirish ===
function parseTextFile(text) {
    const lines = text.split('\n').map(line => line.trim()).filter(line => line !== '');
    const questions = [];
    
    // Har bir savol 6 qatordan iborat deb faraz qilamiz
    for (let i = 0; i < lines.length; i += 6) {
        if (i + 5 < lines.length) {
            questions.push({
                question: lines[i],
                options: [lines[i+1], lines[i+2], lines[i+3], lines[i+4]],
                correct: lines[i+5].toUpperCase() // A, B, C, D
            });
        }
    }
    return questions;
}

// === 3. Guruhda O'yinni Boshlash ===
bot.onText(/\/startquiz (.+)/, async (msg, match) => {
    const chatId = msg.chat.id;
    const quizId = match[1];
    
    if (msg.chat.type === 'private') {
        return bot.sendMessage(chatId, "⚠️ Bu buyruq faqat guruhlarda ishlaydi.");
    }

    try {
        const quizDoc = await db.collection('quizzes').doc(quizId).get();
        if (!quizDoc.exists) return bot.sendMessage(chatId, "❌ Test topilmadi. ID ni tekshiring.");

        const quizData = quizDoc.data();
        
        // O'yin sessiyasini yaratish (Agar avvalgi bo'lsa o'chirish)
        await db.collection('game_sessions').doc(String(chatId)).set({
            quizId: quizId,
            currentQuestionIndex: 0,
            players: {}, 
            isFinished: false
        });

        await bot.sendMessage(chatId, `🚀 TEST BOSHLANDI!\nMavzu: ${quizData.title}\n\nJavob berish uchun 2 soniya vaqt bor!`);
        
        sendNextQuestion(chatId, quizData.questions);
    } catch (e) {
        console.error(e);
    }
});

// === 4. Savol Yuborish ===
async function sendNextQuestion(chatId, questions) {
    const sessionDoc = await db.collection('game_sessions').doc(String(chatId)).get();
    if (!sessionDoc.exists) return;
    const session = sessionDoc.data();
    
    if (session.currentQuestionIndex >= questions.length) {
        return finishGame(chatId); 
    }

    const qIndex = session.currentQuestionIndex;
    const q = questions[qIndex];

    // Tugmalar (Inline Keyboard)
    const keyboard = {
        reply_markup: {
            inline_keyboard: [
                [
                    { text: `A) ${q.options[0]}`, callback_data: `ans_${qIndex}_A` },
                    { text: `B) ${q.options[1]}`, callback_data: `ans_${qIndex}_B` }
                ],
                [
                    { text: `C) ${q.options[2]}`, callback_data: `ans_${qIndex}_C` },
                    { text: `D) ${q.options[3]}`, callback_data: `ans_${qIndex}_D` }
                ]
            ]
        }
    };

    // Eski xabarlarni o'chirish (tozalash uchun) - ixtiyoriy
    await bot.sendMessage(chatId, `❓ Savol ${qIndex + 1}/${questions.length}:\n\n${q.question}`, keyboard);
}

// === 5. Javoblarni Qabul Qilish ===
bot.on('callback_query', async (query) => {
    const chatId = query.message.chat.id;
    const userId = query.from.id;
    const data = query.data; // "ans_0_A" kabi

    // Split qilib olamiz: ["ans", "0", "A"]
    const parts = data.split('_');
    const questionIndex = parseInt(parts[1]);
    const userAnswer = parts[2];

    const sessionDoc = await db.collection('game_sessions').doc(String(chatId)).get();
    if (!sessionDoc.exists) return;
    
    const session = sessionDoc.data();
    const quizDoc = await db.collection('quizzes').doc(session.quizId).get();
    const questions = quizDoc.data().questions;
    const currentQ = questions[questionIndex];

    // Javobni bitta marta hisoblash uchun tekshirish (takrorlanmaslik)
    // Buning uchun `players` ichida javobni saqlash kerak, lekin soddalik uchun shu qoldiramiz.

    const isCorrect = userAnswer === currentQ.correct;
    const score = isCorrect ? 10 : 0;

    // Ballarni yangilash
    await db.collection('game_sessions').doc(String(chatId)).update({
        [`players.${userId}`]: {
            name: query.from.first_name,
            score: admin.firestore.FieldValue.increment(score),
            correctAnswers: admin.firestore.FieldValue.increment(isCorrect ? 1 : 0)
        }
    });

    // Foydalanuvchiga bildirish
    const statusText = isCorrect ? "✅ To'g'ri! (+10 ball)" : `❌ Noto'g'ri! To'g'ri javob: ${currentQ.correct}`;
    await bot.answerCallbackQuery(query.id, { text: statusText, show_alert: false });

    // Keyingi savolga 2 soniyadan keyin o'tamiz
    setTimeout(async () => {
        // Indeksni oshiramiz
        await db.collection('game_sessions').doc(String(chatId)).update({
            currentQuestionIndex: admin.firestore.FieldValue.increment(1)
        });
        sendNextQuestion(chatId, questions);
    }, 2000);
});

// === 6. O'yinni Tugatish va Reyting ===
async function finishGame(chatId) {
    const sessionDoc = await db.collection('game_sessions').doc(String(chatId)).get();
    const session = sessionDoc.data();
    const players = session.players;

    // Reytingni tartiblash
    const leaderboard = Object.values(players).sort((a, b) => b.score - a.score);

    let message = "🏆 TEST YAKUNLANDI!\n\n📊 Natijalar (Eng yuqoridan pastga):\n\n";
    
    if (leaderboard.length === 0) {
        message += "Hech kim javob bermadi.";
    } else {
        leaderboard.forEach((player, index) => {
            const medal = index === 0 ? '🥇' : index === 1 ? '🥈' : index === 2 ? '🥉' : `${index + 1}.`;
            message += `${medal} ${player.name}: ${player.score} ball\n`;
        });
    }

    await bot.sendMessage(chatId, message);
    
    // Sessiyani tozalash
    await db.collection('game_sessions').doc(String(chatId)).delete();
}

// Firebase uchun eksport
exports.bot = functions.https.onRequest((req, res) => bot.handleUpdate(req.body));