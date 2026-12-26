---
title: 架构拆解
category: 开发
slug: architecture
tags: [architecture, 设计]
description: 沿一条真实请求梳理模块和边界。
pinned: false
variables: []
---
沿着 {{入口:最常用的用户操作}} 追踪一次完整请求。先用一行写出调用链，再逐段标出文件、关键函数、输入输出、持久化位置与失败后的行为。

找出一个改动会跨越最多模块的接口。用具体调用点解释耦合，并给出一个能独立验证的小改动。无法从代码确认的部分标为待核实。
