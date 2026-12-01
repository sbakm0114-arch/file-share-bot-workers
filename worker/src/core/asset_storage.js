/**
 * Asset 存储层（Workers 版）
 *
 * 与网关版 storage/asset_storage.js 的区别只有一个：去掉本地 JSON 缓存
 * （data/assets_backup）——Workers 没有本地磁盘，Supabase 是唯一账本，
 * 这也是本次重构「只留 Supabase」的既定口径。函数签名与返回形状与原版一致。
 *
 * 表结构（沿用现有）：assets(id, identity, name, description, creator, cover, thread_id)
 *                     attachments(id, asset_id, filename, url, hash[, backup_url])
 */

function shapeAsset(data) {
    if (!data) return null;
    return {
        id: data.id,
        identity: data.identity,
        name: data.name,
        description: data.description,
        creator: data.creator,
        cover: data.cover,
        attachments: data.attachments || [],
        forum: { threadId: data.thread_id },
    };
}

/** 保存素材；返回 null 表示成功，返回 error 表示账本写入失败（调用方必须处理，不许静默） */
export async function saveAsset(supabase, asset) {
    return await saveToSupabase(supabase, asset);
}

/** 删除一个素材及其附件/标签记录（导入失败回滚用，避免失败留痕把重试误判为重复） */
export async function deleteAsset(supabase, assetId) {
    if (!assetId) return;
    await supabase.from('attachments').delete().eq('asset_id', assetId);
    await supabase.from('tags').delete().eq('asset_id', assetId);
    await supabase.from('assets').delete().eq('id', assetId);
}

export async function getAsset(supabase, id) {
    const { data, error } = await supabase
        .from('assets')
        .select('*, attachments(*)')
        .eq('id', id)
        .single();
    if (data && !error) return shapeAsset(data);
    return null;
}

export async function findByIdentity(supabase, identity) {
    // 不能用 maybeSingle：库里一旦有同 identity 的重复行（双路并发导入撞出来），
    // maybeSingle 会因多行报错、查重直接失效，重复导入会滚雪球。
    // 改为取第一行：有重复行时先认出已有素材，后续可另行清理重复行。
    const { data, error } = await supabase
        .from('assets')
        .select('*, attachments(*)')
        .eq('identity', identity)
        .limit(1);
    if (!error && Array.isArray(data) && data.length > 0) return shapeAsset(data[0]);
    return null;
}

export async function findByHash(supabase, hash) {
    // 同 findByIdentity：多行同 hash 时取第一行，不许让查重因重复行报错失效。
    const { data, error } = await supabase
        .from('attachments')
        .select('*, assets(*)')
        .eq('hash', hash)
        .limit(1);
    if (!error && Array.isArray(data) && data.length > 0) return data[0].assets;
    return null;
}

/** 按源文件名查找（原版只查本地缓存；Workers 版改为查 attachments 表） */
export async function findBySource(supabase, filename) {
    const { data, error } = await supabase
        .from('attachments')
        .select('asset_id')
        .eq('filename', filename)
        .limit(1);
    if (error || !Array.isArray(data) || data.length === 0) return null;
    return getAsset(supabase, data[0].asset_id);
}

/**
 * 清洗要进库的文本：剥掉 NUL 与大部分 C0 控制字符。
 * 角色卡正文里可能混有 \u0000 等字节，PostgreSQL 的 text 列拒收
 * （报错 22P05 unsupported Unicode escape sequence），整行会写不进去——
 * 线上曾有角色卡因此整行写不进库、被反复当新卡导入。保留 \n \r \t。
 */
function cleanText(v) {
    if (typeof v !== 'string') return v;
    return v.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
}

async function saveToSupabase(supabase, asset) {
    const { error: assetError } = await supabase
        .from('assets')
        .upsert({
            id: asset.id,
            identity: cleanText(asset.identity),
            name: cleanText(asset.name),
            description: cleanText(asset.description),
            creator: cleanText(asset.creator),
            cover: cleanText(asset.cover),
            thread_id: asset.forum?.threadId,
        });

    if (assetError) {
        console.error('[Supabase] assets 保存失败:', assetError);
        return assetError;
    }

    // 先查该 asset 已有的附件 hash，只插入新增的，避免重复行
    // （findByHash 已改为容忍多行，但源头少产生重复行仍然更好）
    let existingHashes = new Set();
    try {
        const { data: existRows } = await supabase
            .from('attachments')
            .select('hash')
            .eq('asset_id', asset.id);
        if (Array.isArray(existRows)) {
            existingHashes = new Set(existRows.map(r => r.hash));
        }
    } catch (e) {
        console.error('[Supabase] 查询已有附件失败:', e.message);
    }

    for (const file of asset.attachments || []) {
        if (file.hash && existingHashes.has(file.hash)) continue;

        const row = {
            asset_id: asset.id,
            filename: cleanText(file.filename),
            url: cleanText(file.url),
            hash: file.hash,
        };
        if (file.backup_url) row.backup_url = file.backup_url;

        let { error: fileError } = await supabase.from('attachments').insert(row);

        // 老表没有 backup_url 列时去掉该字段重试一次（不让备份外链拖垮主流程）
        if (fileError && file.backup_url) {
            delete row.backup_url;
            ({ error: fileError } = await supabase.from('attachments').insert(row));
        }

        if (fileError) {
            console.error('[Supabase] attachment 保存失败:', fileError);
        } else if (file.hash) {
            existingHashes.add(file.hash);
        }
    }
}
