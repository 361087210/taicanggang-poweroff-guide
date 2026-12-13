#import "TcgCosPlugin.h"
#import <QCloudCOSXML/QCloudCOSXML.h>
#import <QCloudCOSXML/QCloudCOSTransferMangerService.h>

/**
 * TcgCosPlugin — iOS 原生 COS SDK 桥接
 * 临时密钥由 JS 层传入（每次请求构造 QCloudCredential），原生侧不持有永久密钥。
 * 分块上传/断点续传由 QCloudCOSXMLUploadObjectRequest + TransferManager 处理。
 */
@implementation TcgCosPlugin

- (QCloudCOSXMLService *)serviceFor:(NSDictionary *)o {
    NSDictionary *c = o[@"credentials"];
    QCloudServiceConfiguration *cfg = [QCloudServiceConfiguration new];
    QCloudCOSXMLEndPoint *ep = [QCloudCOSXMLEndPoint new];
    ep.regionName = o[@"region"];
    ep.useHTTPS = YES;
    cfg.endpoint = ep;
    cfg.signatureProvider = self;  // 需实现 QCloudSignatureProvider，从 self.currentCred 构造签名
    [QCloudCOSXMLService registerDefaultCOSXMLWithConfiguration:cfg];
    [QCloudCOSTransferMangerService registerDefaultCOSTransferMangerWithConfiguration:cfg];
    return [QCloudCOSXMLService defaultCOSXML];
}

- (void)upload:(CDVInvokedUrlCommand *)command {
    NSDictionary *o = command.arguments[0];
    [self serviceFor:o];
    QCloudCOSXMLUploadObjectRequest *req = [QCloudCOSXMLUploadObjectRequest new];
    req.bucket = o[@"bucket"];
    req.object = o[@"key"];
    NSString *p = o[@"filePath"];
    req.body = [NSURL fileURLWithPath:p];
    if (o[@"sha256"]) {
        req.customHeaders = @{ @"x-cos-meta-sha256": o[@"sha256"] };
    }
    __weak TcgCosPlugin *weakSelf = self;
    [req setFinishBlock:^(QCloudUploadObjectResult *result, NSError *error) {
        CDVPluginResult *r;
        if (error) {
            r = [CDVPluginResult resultWithStatus:CDVCommandStatus_ERROR messageAsString:error.localizedDescription];
        } else {
            NSDictionary *res = @{ @"key": o[@"key"], @"etag": result.eTag ?: @"" };
            r = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:res];
        }
        [weakSelf.commandDelegate sendPluginResult:r callbackId:command.callbackId];
    }];
    [[QCloudCOSTransferMangerService defaultCOSTransferManager] UploadObject:req];
}

- (void)head:(CDVInvokedUrlCommand *)command {
    NSDictionary *o = command.arguments[0];
    QCloudCOSXMLService *svc = [self serviceFor:o];
    QCloudGetObjectRequest *req = [QCloudGetObjectRequest new];
    req.bucket = o[@"bucket"]; req.object = o[@"key"];
    __weak TcgCosPlugin *weakSelf = self;
    [req setFinishBlock:^(id outputObject, NSError *error) {
        CDVPluginResult *r;
        if (error) {
            r = [CDVPluginResult resultWithStatus:CDVCommandStatus_ERROR messageAsString:error.localizedDescription];
        } else {
            r = [CDVPluginResult resultWithStatus:CDVCommandStatus_OK
                             messageAsDictionary:@{ @"exists": @YES, @"key": o[@"key"] }];
        }
        [weakSelf.commandDelegate sendPluginResult:r callbackId:command.callbackId];
    }];
    [svc GetObject:req];
}

- (void)remove:(CDVInvokedUrlCommand *)command {
    NSDictionary *o = command.arguments[0];
    QCloudCOSXMLService *svc = [self serviceFor:o];
    QCloudDeleteObjectRequest *req = [QCloudDeleteObjectRequest new];
    req.bucket = o[@"bucket"]; req.object = o[@"key"];
    __weak TcgCosPlugin *weakSelf = self;
    [req setFinishBlock:^(id outputObject, NSError *error) {
        CDVPluginResult *r = error
            ? [CDVPluginResult resultWithStatus:CDVCommandStatus_ERROR messageAsString:error.localizedDescription]
            : [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:@{ @"ok": @YES }];
        [weakSelf.commandDelegate sendPluginResult:r callbackId:command.callbackId];
    }];
    [svc DeleteObject:req];
}

- (void)signGetUrl:(CDVInvokedUrlCommand *)command {
    NSDictionary *o = command.arguments[0];
    [self serviceFor:o];
    QCloudGetPresignedURLRequest *req = [QCloudGetPresignedURLRequest new];
    req.bucket = o[@"bucket"]; req.object = o[@"key"]; req.httpMethod = @"GET";
    __weak TcgCosPlugin *weakSelf = self;
    [req setFinishBlock:^(QCloudGetPresignedURLResult *result, NSError *error) {
        CDVPluginResult *r = error
            ? [CDVPluginResult resultWithStatus:CDVCommandStatus_ERROR messageAsString:error.localizedDescription]
            : [CDVPluginResult resultWithStatus:CDVCommandStatus_OK messageAsDictionary:@{ @"url": result.presienedURL ?: @"" }];
        [weakSelf.commandDelegate sendPluginResult:r callbackId:command.callbackId];
    }];
    [[QCloudCOSXMLService defaultCOSXML] getPresignedURL:req];
}

#pragma mark - QCloudSignatureProvider
// TODO: 实现 signatureWithFields，用 self.currentCred（来自最近一次 o[@"credentials"]）
// 构造 QCloudCredential → QCloudAuthentationV5Creator → signatureForData → continueBlock。
// 注意用服务端下发的 StartTime/ExpiredTime 做签名时间，规避设备时钟漂移。

@end
