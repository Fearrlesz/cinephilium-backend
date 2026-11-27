const mongoose = require('mongoose');

// Одноразовый замок бутстрапа первого администратора.
//
// `_id` фиксирован, поэтому в коллекции может существовать не больше одного
// документа: `create()` второго параллельного запроса падает на duplicate key,
// и админом становится ровно один. Это заменяет `estimatedDocumentCount()`,
// который в гонке двух первых регистраций видел 0 у обоих запросов.
const bootstrapLockSchema = new mongoose.Schema({
  _id:    { type: String, required: true },
  usedAt: { type: Date, default: Date.now },
  usedBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  ip:     { type: String, default: '' }
}, { versionKey: false });

module.exports = mongoose.model('BootstrapLock', bootstrapLockSchema);
