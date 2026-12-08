// 固定聊天客户端需要的模型元数据，避免桌面端模型目录重新启用编程和协作工具。
// 请求仍由真实 Codex CLI 发出，模型名称、接口和凭证沿用用户配置。
export function chatModelCatalog(config) {
  return { models: [{
    slug: config.aiModel, display_name: config.aiModel, description: null,
    default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low', description: '快速回复' }],
    shell_type: 'disabled', visibility: 'list', supported_in_api: true, priority: 0,
    base_instructions: config.systemPrompt,
    include_skills_usage_instructions: false, include_plugin_usage_instructions: false, include_apps_usage_instructions: false,
    default_reasoning_summary: 'none', support_verbosity: true, default_verbosity: 'low',
    apply_patch_tool_type: null, web_search_tool_type: 'text',
    truncation_policy: { mode: 'tokens', limit: 10000 },
    experimental_supported_tools: [], input_modalities: ['text', 'image'],
    tool_mode: 'direct', use_responses_lite: false,
  }] };
}
