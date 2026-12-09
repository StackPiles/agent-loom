/** Known optional indexes. Older v1 archives remain readable; unknown schema is refused. */
export const HISTORY_INDEX_SQL = {
  objects_message_room_created:
    "CREATE INDEX objects_message_room_created ON objects(json_extract(data,'$.roomId'),created_at) WHERE kind='messages'",
  objects_message_task_created:
    "CREATE INDEX objects_message_task_created ON objects(json_extract(data,'$.taskId'),created_at) WHERE kind='messages'",
  objects_activity_room_created:
    "CREATE INDEX objects_activity_room_created ON objects(json_extract(data,'$.roomId'),created_at,id) WHERE kind='activities'",
  objects_activity_task_created:
    "CREATE INDEX objects_activity_task_created ON objects(json_extract(data,'$.taskId'),created_at,id) WHERE kind='activities'",
} as const;
