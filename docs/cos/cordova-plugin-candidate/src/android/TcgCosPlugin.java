package com.taicanggang.cordova;

import android.net.Uri;
import org.apache.cordova.CordovaPlugin;
import org.apache.cordova.CallbackContext;
import org.apache.cordova.PluginResult;
import org.json.JSONArray;
import org.json.JSONObject;

import com.qcloud.cos.COSClient;
import com.qcloud.cos.ClientConfig;
import com.qcloud.cos.auth.BasicSessionCredentials;
import com.qcloud.cos.model.PutObjectRequest;
import com.qcloud.cos.model.DeleteObjectRequest;
import com.qcloud.cos.model.GetObjectMetadataRequest;
import com.qcloud.cos.model.GeneratePresignedUrlRequest;
import com.qcloud.cos.model.ObjectMetadata;
import com.qcloud.cos.region.Region;
import com.qcloud.cos.transfer.TransferManager;
import com.qcloud.cos.transfer.Upload;
import com.qcloud.cos.http.HttpMethodName;

import java.io.File;
import java.net.URL;
import java.util.Date;

/**
 * TcgCosPlugin — Android 原生 COS SDK 桥接
 * 临时密钥由 JS 层通过 14-cos-transport.js 传入，原生侧不持有永久密钥。
 * 分块上传/断点续传由 TransferManager.upload(bucket,key,file) 自动处理。
 */
public class TcgCosPlugin extends CordovaPlugin {

    @Override
    public boolean execute(String action, JSONArray args, CallbackContext callback) {
        try {
            JSONObject o = args.getJSONObject(0);
            switch (action) {
                case "upload":   upload(o, callback);   return true;
                case "head":     head(o, callback);     return true;
                case "remove":   remove(o, callback);   return true;
                case "signGetUrl": signGetUrl(o, callback); return true;
                default: callback.error("unknown action: " + action); return false;
            }
        } catch (Exception e) {
            callback.error(e.getMessage());
            return false;
        }
    }

    private COSClient client(JSONObject o) throws Exception {
        JSONObject c = o.getJSONObject("credentials");
        BasicSessionCredentials cred = new BasicSessionCredentials(
                c.getString("tmpSecretId"),
                c.getString("tmpSecretKey"),
                c.has("securityToken") ? c.getString("securityToken") : c.getString("token"));
        ClientConfig cfg = new ClientConfig(new Region(o.getString("region")));
        return new COSClient(cred, cfg);
    }

    private void upload(JSONObject o, final CallbackContext cb) throws Exception {
        final COSClient cos = client(o);
        String bucket = o.getString("bucket"), key = o.getString("key");
        String filePath = o.getString("filePath");
        File file = new File(filePath);
        final TransferManager tm = new TransferManager(cos);
        PutObjectRequest req = new PutObjectRequest(bucket, key, file);
        ObjectMetadata meta = new ObjectMetadata();
        if (o.has("sha256")) meta.addUserMetadata("sha256", o.getString("sha256"));
        meta.addUserMetadata("uploader", "tcg-app");
        if (o.has("mime")) meta.setContentType(o.getString("mime"));
        req.setMetadata(meta);
        Upload upload = tm.upload(req);
        // 进度回调（简化：轮询方式；生产可加 ProgressListener）
        final long total = file.length();
        while (upload.isDone() == false) {
            double pct = upload.getProgress().getTransfered() * 100.0 / Math.max(total, 1);
            PluginResult pr = new PluginResult(PluginResult.Status.OK, (float) pct);
            pr.setKeepCallback(true);
            cb.sendPluginResult(pr);
            try { Thread.sleep(200); } catch (InterruptedException ignore) {}
        }
        JSONObject res = new JSONObject();
        res.put("key", key);
        res.put("etag", upload.getResult().getETag());
        res.put("versionId", upload.getResult().getVersionId() == null ? "" : upload.getResult().getVersionId());
        tm.shutdownNow(); cos.shutdown();
        cb.success(res);
    }

    private void head(JSONObject o, CallbackContext cb) throws Exception {
        COSClient cos = client(o);
        ObjectMetadata m = cos.getObjectMetadata(new GetObjectMetadataRequest(o.getString("bucket"), o.getString("key")));
        JSONObject res = new JSONObject();
        res.put("exists", true);
        res.put("etag", m.getETag());
        res.put("size", m.getContentLength());
        if (m.getUserMetaData() != null && m.getUserMetaData().containsKey("sha256"))
            res.put("sha256", m.getUserMetaData().get("sha256"));
        cos.shutdown();
        cb.success(res);
    }

    private void remove(JSONObject o, CallbackContext cb) throws Exception {
        COSClient cos = client(o);
        cos.deleteObject(new DeleteObjectRequest(o.getString("bucket"), o.getString("key")));
        cos.shutdown();
        cb.success(new JSONObject().put("ok", true));
    }

    private void signGetUrl(JSONObject o, CallbackContext cb) throws Exception {
        COSClient cos = client(o);
        GeneratePresignedUrlRequest req = new GeneratePresignedUrlRequest(o.getString("bucket"), o.getString("key"), HttpMethodName.GET);
        req.setExpiration(new Date(System.currentTimeMillis() + o.optLong("expires", 7200) * 1000));
        URL url = cos.generatePresignedUrl(req);
        cos.shutdown();
        cb.success(new JSONObject().put("url", url.toString()));
    }
}
