const fail = (status, message) => Object.assign(new Error(message), { status });
function validateQuestion(body = {}) {
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    const options = Array.isArray(body.options) ? body.options.map(value => typeof value === 'string' ? value.trim() : '') : [];
    if (!text || text.length > 255) throw fail(400, 'La pregunta debe tener entre 1 y 255 caracteres.');
    if (options.length !== 4 || options.some(value => !value || value.length > 500)) throw fail(400, 'Completá cuatro opciones de hasta 500 caracteres.');
    if (new Set(options.map(value => value.toLocaleLowerCase())).size !== 4) throw fail(400, 'Las opciones deben ser diferentes.');
    if (!Number.isInteger(body.correctOption) || body.correctOption < 0 || body.correctOption > 3) throw fail(400, 'Elegí una respuesta correcta.');
    return { text, options, correctOption: body.correctOption };
}
function validateQuiz(body = {}) {
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!name || name.length > 255) throw fail(400, 'El nombre debe tener entre 1 y 255 caracteres.');
    if (!Array.isArray(body.questions) || !body.questions.length || body.questions.length > 200) throw fail(400, 'Seleccioná entre 1 y 200 preguntas.');
    const questions = body.questions.map((q, index) => {
        if (!Number.isInteger(q.question_id) || q.question_id < 1 || !Number.isInteger(q.time_limit) || q.time_limit < 5 || q.time_limit > 300) throw fail(400, 'Cada pregunta requiere un ID válido y una duración de 5 a 300 segundos.');
        return { question_id: q.question_id, time_limit: q.time_limit, display_order: index };
    });
    if (new Set(questions.map(q => q.question_id)).size !== questions.length) throw fail(400, 'No repitas preguntas en el mismo cuestionario.');
    return { name, questions };
}
async function transaction(db, task, lockCatalogue = true) {
    const client = await db.getClient();
    try {
        await client.query('BEGIN');
        // Serialize catalogue changes and activation so every version is a coherent snapshot.
        if (lockCatalogue) await client.query('SELECT pg_advisory_xact_lock(723041)');
        const result = await task(client);
        await client.query('COMMIT');
        return result;
    } catch (error) { await client.query('ROLLBACK'); throw error; }
    finally { client.release(); }
}
async function quizContent(client, id) {
    const { rows } = await client.query(`SELECT q.id, q.revision, q.text, q.options, q.correct_option, q.archived_at,
        qq.time_limit, qq.display_order FROM quiz_questions qq JOIN questions q ON q.id=qq.question_id
        WHERE qq.quiz_id=$1 ORDER BY qq.display_order,qq.id`, [id]);
    return rows;
}
async function recordQuizVersion(client, quiz) {
    const content = await quizContent(client, quiz.id);
    await client.query('INSERT INTO quiz_versions(quiz_id,revision,name,content) VALUES($1,$2,$3,$4)', [quiz.id, quiz.revision, quiz.name, JSON.stringify(content)]);
    return { ...quiz, questions: content };
}
async function saveQuestion(db, id, body) {
    const q = validateQuestion(body);
    return transaction(db, async client => {
        let row;
        if (id) {
            const existing = await client.query('SELECT * FROM questions WHERE id=$1 AND archived_at IS NULL FOR UPDATE', [id]);
            if (!existing.rows[0]) throw fail(404, 'Pregunta no encontrada.');
            if (body.revision !== existing.rows[0].revision) throw fail(409, 'La pregunta cambió en otra ventana. Recargá antes de guardar.');
            const result = await client.query('UPDATE questions SET text=$1,options=$2,correct_option=$3,revision=revision+1 WHERE id=$4 RETURNING *', [q.text,q.options,q.correctOption,id]);
            row = result.rows[0];
        } else {
            const result = await client.query('INSERT INTO questions(text,options,correct_option) VALUES($1,$2,$3) RETURNING *', [q.text,q.options,q.correctOption]);
            row = result.rows[0];
        }
        await client.query('INSERT INTO question_versions(question_id,revision,text,options,correct_option) VALUES($1,$2,$3,$4,$5)', [row.id,row.revision,row.text,JSON.stringify(row.options),row.correct_option]);
        // An original edit affects future uses; each affected quiz gets a new immutable version.
        if (id) {
            const changed = await client.query(`UPDATE quizzes SET revision=revision+1 WHERE id IN
                (SELECT quiz_id FROM quiz_questions WHERE question_id=$1) RETURNING *`, [id]);
            for (const quiz of changed.rows) await recordQuizVersion(client, quiz);
        }
        return row;
    });
}
async function saveQuiz(db, id, body) {
    const quiz = validateQuiz(body);
    return transaction(db, async client => {
        let row;
        const ids = quiz.questions.map(q => q.question_id);
        const existingQuestions = await client.query('SELECT id FROM questions WHERE id=ANY($1::int[])', [ids]);
        if (existingQuestions.rows.length !== ids.length) throw fail(400, 'Hay preguntas que ya no existen. Actualizá el banco.');
        if (id) {
            const existing = await client.query('SELECT * FROM quizzes WHERE id=$1 AND archived_at IS NULL FOR UPDATE', [id]);
            if (!existing.rows[0]) throw fail(404, 'Cuestionario no encontrado.');
            if (body.revision !== existing.rows[0].revision) throw fail(409, 'El cuestionario cambió en otra ventana. Recargá antes de guardar.');
            row = (await client.query('UPDATE quizzes SET name=$1,revision=revision+1 WHERE id=$2 RETURNING *', [quiz.name,id])).rows[0];
            await client.query('DELETE FROM quiz_questions WHERE quiz_id=$1', [id]);
        } else row = (await client.query('INSERT INTO quizzes(name) VALUES($1) RETURNING *', [quiz.name])).rows[0];
        for (const q of quiz.questions) await client.query('INSERT INTO quiz_questions(quiz_id,question_id,time_limit,display_order) VALUES($1,$2,$3,$4)', [row.id,q.question_id,q.time_limit,q.display_order]);
        return recordQuizVersion(client, row);
    });
}
function registerContentRoutes(app, db) {
    const route = handler => async (req,res) => {
        try { await handler(req,res); }
        catch (error) { console.error('Content request failed:', error.code || error.status || error.name); res.status(error.status || 500).json({error:error.status ? error.message : 'No se pudo completar la operación.'}); }
    };
    app.get('/api/questions',route(async (req,res) => res.json((await db.query(`SELECT q.*, (SELECT COUNT(*) FROM quiz_questions qq JOIN quizzes z ON z.id=qq.quiz_id WHERE qq.question_id=q.id AND z.archived_at IS NULL)::int AS usage_count FROM questions q WHERE q.archived_at IS NULL ORDER BY q.id DESC`)).rows)));
    app.post('/api/questions',route(async(req,res) => res.status(201).json(await saveQuestion(db,null,req.body))));
    app.put('/api/questions/:id',route(async(req,res) => res.json(await saveQuestion(db,req.params.id,req.body))));
    app.get('/api/questions/:id/versions',route(async(req,res) => res.json((await db.query('SELECT * FROM question_versions WHERE question_id=$1 ORDER BY revision DESC',[req.params.id])).rows)));
    app.delete('/api/questions/:id',route(async(req,res) => {
        const result=await db.query('UPDATE questions SET archived_at=clock_timestamp() WHERE id=$1 AND archived_at IS NULL RETURNING id',[req.params.id]);
        if(!result.rowCount)throw fail(404,'Pregunta no encontrada.');
        res.json({message:'Pregunta archivada. Sus usos y registros históricos se conservan.'});
    }));
    app.get('/api/quizzes',route(async(req,res) => res.json((await db.query(`SELECT q.*, (SELECT COUNT(*) FROM quiz_questions WHERE quiz_id=q.id)::int AS question_count FROM quizzes q WHERE q.archived_at IS NULL ORDER BY q.id DESC`)).rows)));
    app.get('/api/quizzes/:id',route(async(req,res) => {
        const quiz=(await db.query('SELECT * FROM quizzes WHERE id=$1 AND archived_at IS NULL',[req.params.id])).rows[0];
        if(!quiz)throw fail(404,'Cuestionario no encontrado.');
        res.json({...quiz,questions:await quizContent(db,quiz.id)});
    }));
    app.post('/api/quizzes',route(async(req,res) => res.status(201).json(await saveQuiz(db,null,req.body))));
    app.put('/api/quizzes/:id',route(async(req,res) => res.json(await saveQuiz(db,req.params.id,req.body))));
    app.get('/api/quizzes/:id/versions',route(async(req,res) => res.json((await db.query('SELECT * FROM quiz_versions WHERE quiz_id=$1 ORDER BY revision DESC',[req.params.id])).rows)));
    app.delete('/api/quiz/:id',route(async(req,res) => {
        const result=await db.query('UPDATE quizzes SET archived_at=clock_timestamp() WHERE id=$1 AND archived_at IS NULL RETURNING id',[req.params.id]);
        if(!result.rowCount)throw fail(404,'Cuestionario no encontrado.');
        res.json({message:'Cuestionario archivado; historial conservado.'});
    }));
}
module.exports={fail,validateQuestion,validateQuiz,transaction,quizContent,registerContentRoutes,saveQuestion,saveQuiz};
