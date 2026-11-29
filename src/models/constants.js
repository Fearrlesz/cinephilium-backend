// Общие константы моделей.
//
// DECISION: B8/target-types — список типов целей комментария живёт в одном
// месте. Сейчас это только film и review; person/list/studio появятся
// отдельным изменением, и расширять нужно ровно здесь, а не в enum схемы,
// фильтрах роутов и миграциях по отдельности.
const COMMENT_TARGET_TYPES = ['film', 'review'];

module.exports = { COMMENT_TARGET_TYPES };
