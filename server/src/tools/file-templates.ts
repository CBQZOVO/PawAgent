// IDE 新建文件模板：只给最小可用骨架，避免在工程里塞无意义的样板代码。
const README = `# 项目说明

## 简介

简要说明这个项目做什么、给谁用。

## 本地运行

\`\`\`bash
# 安装依赖
# 启动服务
\`\`\`

## 目录结构

- \`src/\`：源码
- \`tests/\`：测试
`;

const GITLAB_CI = `stages:
  - build
  - test

variables:
  GIT_DEPTH: "1"

cache:
  key: $CI_COMMIT_REF_SLUG
  paths:
    - .cache/

build:
  stage: build
  script:
    - echo "在这里执行构建命令"
  artifacts:
    paths:
      - dist/
    expire_in: 1 week

test:
  stage: test
  script:
    - echo "在这里执行测试命令"
`;

const GITIGNORE = `# ===== Java / Maven / Gradle =====
*.class
*.jar
*.war
*.ear
*.log
target/
build/
out/
.gradle/
.mvn/timing.properties
.mvn/wrapper/maven-wrapper.jar

# ===== Go =====
bin/
pkg/
*.test
*.out
vendor/
go.work.sum

# ===== Node / Vue / Frontend =====
node_modules/
dist/
.next/
.nuxt/
.output/
.cache/
coverage/
.vite/
.temp/
*.tsbuildinfo
npm-debug.log*
yarn-debug.log*
yarn-error.log*
pnpm-debug.log*

# ===== Python =====
__pycache__/
*.py[cod]
*.egg-info/
.venv/
venv/
.pytest_cache/
.mypy_cache/
.ruff_cache/

# ===== IDE / Editor =====
.idea/
*.iml
.vscode/*
!.vscode/settings.json
!.vscode/tasks.json
!.vscode/launch.json
!.vscode/extensions.json
*.swp
*.swo

# ===== OS / Archive =====
.DS_Store
Thumbs.db
desktop.ini
*.zip
*.tar
*.gz
*.7z

# ===== Local env / secrets =====
.env
.env.*
!.env.example
*.local
*.pem
*.key
secrets.json
.credentials
`;

function javaTemplate(name: string): string {
  const raw = name.slice(0, -5);
  const cls = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(raw) ? raw : 'Main';
  return `public class ${cls} {\n    public static void main(String[] args) {\n        // TODO: 实现入口逻辑\n    }\n}\n`;
}

/** 按文件名返回模板；没有匹配时返回空串（创建空文件） */
export function templateForFile(name: string): string {
  const file = name.split(/[\\/]/).pop() || '';
  if (file.toLowerCase() === 'readme.md') return README;
  if (file === '.gitignore') return GITIGNORE;
  if (file === '.gitlab-ci.yml') return GITLAB_CI;
  if (file.endsWith('.java')) return javaTemplate(file);
  if (file.endsWith('.go')) return 'package main\n\nimport "fmt"\n\nfunc main() {\n\tfmt.Println("hello")\n}\n';
  if (file.endsWith('.vue')) {
    const cls = file.replace(/\.vue$/, '').replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-|-$/g, '') || 'page';
    return `<template>\n  <div class="${cls}">\n    <!-- TODO: 页面内容 -->\n  </div>\n</template>\n\n<script setup lang="ts">\n</script>\n\n<style scoped>\n</style>\n`;
  }
  return '';
}
