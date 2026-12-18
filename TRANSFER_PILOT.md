# Thí điểm giao nhận máy

1. MongoDB cần hỗ trợ transaction (replica set hoặc Atlas), kể cả khi dùng lệnh cũ. Chạy npm run test:transfer trong môi trường phát triển. Không trỏ kiểm thử vào dữ liệu thật.
2. Đối chiếu lệnh pending/approved, máy đổi vị trí ngoài lệnh, máy trùng lệnh và số máy có mặt tại hai cơ sở. Lệnh cũ không có giờ xuất: xác minh với hai đầu trước khi bàn giao, không suy ra từ giờ duyệt.
3. Deploy BE trước, FE sau. Trên Render của BE, đặt TRANSFER_V2_PLANT_IDS bằng hai _id cơ sở Phú Sơn và Hải Đăng 1 cách nhau bằng dấu phẩy, không phải tên hoặc mã viết tắt. Cả hai đầu phải thuộc danh sách, kể cả nội bộ. Không dùng * khi thí điểm. GET /transfers/config sau đăng nhập phải trả version 2 và đúng danh sách. Kiểm tra có ô Mục đích trước khi tạo.
4. Kiểm tra trên thiết bị thật với quản lý hai đầu: duyệt chưa đổi vị trí; xuất 5, nhận 4, còn 1 đang đi. Kiểm tra GPS, sơ đồ, phiếu xuất, thông báo và cả máy chờ lắp. Đối chiếu 7/8 phễu và nhận bổ sung. Dùng camera thật, thử mất mạng và gửi lại. Xác minh cơ sở thứ ba không xem được lệnh hoặc chứng từ. Đối chiếu số liệu cuối ngày từng mã trước khi mở rộng.
5. Tạm dừng: đặt TRANSFER_V2_PLANT_IDS=off để ngừng tạo lệnh v2, giữ BE và FE mới để xử lý nốt các lệnh v2 hiện hữu. Không khôi phục bản sao DB đè lên các giao dịch đã phát sinh.

Ảnh dùng dịch vụ tải ảnh hiện có của FE. Kiểm tra chính sách truy cập URL ảnh và quyền tài khoản trước khi dùng chứng từ nhạy cảm. Nhắc quá hạn quét mỗi 15 phút, tối đa một lần mỗi lệnh được chọn; cần theo dõi lỗi gửi riêng trên máy chủ.
