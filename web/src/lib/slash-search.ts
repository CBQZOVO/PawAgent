/** 内置命令的拼音/首字母：零依赖，只为中文用户能按 ysu / ys 找到“压缩” */
export const CMD_PINYIN: Record<string, { py: string; initials: string }> = {
  '/compact': { py: 'yasuo yasuoshangxiawen', initials: 'ys ysshxw' },
  '/handoff': { py: 'jiaojie jiaojiehuixia', initials: 'jj jjhx' },
  '/btw': { py: 'panglu pidu pangsideda', initials: 'pl pd psdd' },
  '/plan': { py: 'jihua jihuamoshii', initials: 'jh jhms' },
};

/** 中文描述、命令名、拼音、首字母任意一处包含查询词即命中 */
export function fuzzyHas(haystack: string, needle: string): boolean {
  const q = needle.toLowerCase().trim();
  return !q || haystack.toLowerCase().includes(q);
}
