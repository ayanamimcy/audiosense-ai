exports.up = async (knex) => {
  await knex.schema.createTable('interview_profiles', t => {
    t.string('id').primary();
    t.string('workspaceId').notNullable().references('id').inTable('workspaces').onDelete('CASCADE');
    t.string('userId').notNullable();
    t.string('revision').notNullable();
    t.text('name').notNullable();
    t.text('resume').notNullable();
    t.text('job').notNullable();
    t.text('script').notNullable();
    t.index(['userId','workspaceId']);
  });
  await knex.schema.createTable('interview_sessions', t => {
    t.string('sessionId').primary();
    t.string('id').notNullable().references('id').inTable('interview_profiles').onDelete('CASCADE');
    t.string('revision').notNullable();
    t.bigInteger('expiresAt').notNullable().index();
  });
};
exports.down = async (knex) => {
  await knex.schema.dropTable('interview_sessions');
  await knex.schema.dropTable('interview_profiles');
};
